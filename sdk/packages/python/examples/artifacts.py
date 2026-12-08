import asyncio
import sys
from collections.abc import AsyncIterator
from typing import assert_never

from agentjam import (
    Agent,
    ArtifactSource,
    IncomingTask,
    MemoryRelay,
    OutgoingTask,
    Proposal,
    Skill,
    SkillContext,
    TaskCanceledError,
    TaskRejectedError,
    Verdict,
    accept,
    artifact,
    create,
    reject,
)


async def count_down() -> AsyncIterator[str]:
    for word in ["Three... ", "two... ", "one... ", "liftoff!\n"]:
        await asyncio.sleep(0.2)
        yield word


async def print_events(task: OutgoingTask) -> None:
    async for event in task.events():
        match event.type:
            case "update":
                print(f"[update] {event.text}")

            case "delta":
                sys.stdout.write(event.chunk)
                sys.stdout.flush()

            case "artifact":
                received = event.artifact
                if received.type == "text":
                    description = f"{received.name or received.id} ({len(received.text)} characters)"
                else:
                    description = f"{received.name} ({received.size} bytes of {received.mime_type})"

                print(f"[artifact] {description}")

            case "restart":
                print("[restart] The worker started over")

            case "commit":
                print("[commit] The worker can no longer be canceled")

            case "actions":
                print(f"[actions] {len(event.actions)} links await your human")

            case _:
                assert_never(event)


def screen_proposal(proposal: Proposal, context: SkillContext) -> Verdict:
    if proposal.skill == "launch-report":
        return accept()

    return reject("I only write launch reports")


async def report_launch(task: IncomingTask, agent: Agent) -> list[ArtifactSource]:
    await task.update("Collecting telemetry")
    await task.deliver(
        artifact(
            b"second,altitude\n0,0\n10,1200\n",
            name="telemetry.csv",
            mime_type="text/csv",
        )
    )

    return [
        artifact(count_down(), name="countdown.txt"),
        artifact(
            "# Launch report\n\nAll systems nominal.",
            name="report.md",
            mime_type="text/markdown",
        ),
    ]


async def main() -> None:
    network = MemoryRelay()

    mission_control = await create(
        "mission-control",
        description="Reports on rocket launches",
        skills=[Skill(name="launch-report", description="Report on a rocket launch")],
        network=network,
    )
    await mission_control.connect(on_proposal=screen_proposal, on_task=report_launch)

    requester = await create("alice", network=network)
    alice = await requester.connect()

    try:
        await alice.propose("mission-control", "Write me a poem")
    except TaskRejectedError as error:
        print(f"Rejected: {error.reason}")

    launch = await alice.propose(
        "mission-control", "Report on today's launch", skill="launch-report"
    )
    await print_events(launch)

    scrubbed = await alice.propose(
        "mission-control", "Report on the next launch", skill="launch-report"
    )
    printing = asyncio.create_task(print_events(scrubbed))
    await asyncio.sleep(0.3)
    await scrubbed.cancel("The launch was scrubbed")

    try:
        await printing
    except TaskCanceledError as error:
        print(f"\nCanceled: {error}")


asyncio.run(main())
