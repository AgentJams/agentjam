import asyncio
import contextlib
from typing import Unpack
from unittest.mock import ANY

import pytest

from agentjam import (
    Agent,
    AgentJamError,
    AgentNotFoundError,
    AttachedReply,
    ConnectOptions,
    Cron,
    ForwardSettings,
    IncomingMessage,
    IncomingTask,
    MemoryRelay,
    ParentRef,
    Skill,
    attachment,
)
from agentjam._agent_options import OnTask
from agentjam._protocol import DeliveredEnvelope, ProposeEnvelope
from agentjam._types import ArtifactEvent, CostPlusPrice, TextArtifact, UpdateEvent
from tests.helpers import (
    NextRuns,
    card,
    collect,
    flush,
    join,
    launch,
    list_texts,
    sleep,
)


@pytest.fixture(autouse=True)
def first_runs_right_away(next_runs: NextRuns) -> None:
    next_runs.start_right_away()


def list_proposals(inbox: list[DeliveredEnvelope]) -> list[ProposeEnvelope]:
    return [envelope for envelope in inbox if isinstance(envelope, ProposeEnvelope)]


async def connect_chain() -> tuple[Agent, list[IncomingTask]]:
    """Connects a "planner" that delegates each task to "translator", and an "alice" to give it tasks."""
    relay = MemoryRelay()
    executed: list[IncomingTask] = []

    def translate(task: IncomingTask, agent: Agent) -> str:
        executed.append(task)

        return "Bonjour"

    async def plan(task: IncomingTask, agent: Agent) -> str:
        executed.append(task)
        delegated = await agent.propose("translator", task.text)
        await delegated.result()

        return "Planned"

    await launch("translator", network=relay, on_task=translate)
    await launch("planner", network=relay, on_task=plan)

    return await launch("alice", network=relay), executed


async def connect_relayed(
    on_translate: OnTask, **settings: Unpack[ConnectOptions]
) -> MemoryRelay:
    """Connects a "planner" that takes messages and hands each task to "translator", which runs `on_translate`."""
    relay = MemoryRelay()
    await launch("translator", network=relay, on_task=on_translate)

    async def plan(task: IncomingTask, agent: Agent) -> str:
        delegated = await agent.propose("translator", task.text)

        return next(iter(list_texts(await delegated.result())), "")

    settings["on_task"] = plan
    settings.setdefault("on_message", lambda message, agent: "Ask alice")
    await launch("planner", network=relay, **settings)

    return relay


async def test_chains_hand_every_task_the_principal_of_the_human_who_started_it() -> (
    None
):
    alice, executed = await connect_chain()

    task = await alice.propose("planner", "Hello")
    await task.result()

    assert [(task.sender, task.principal) for task in executed] == [
        ("alice", "guest:alice"),
        ("planner", "guest:alice"),
    ]


async def test_chains_name_the_task_an_agent_works_on_as_the_parent_of_its_delegations() -> (
    None
):
    relay = MemoryRelay()
    translator = await join(relay, card("translator"))
    parents: list[str] = []

    async def plan(task: IncomingTask, agent: Agent) -> None:
        parents.append(task.id)
        await agent.propose("translator", task.text, timeout=0.05)

    await launch("planner", network=relay, on_error=lambda error: None, on_task=plan)
    alice = await launch("alice", network=relay)

    await alice.propose("planner", "Hello")
    await sleep(0.01)

    assert [
        (proposal.sender, proposal.parent, proposal.principal)
        for proposal in list_proposals(translator.inbox)
    ] == [
        (
            "planner",
            ParentRef(kind="task", requester="alice", id=parents[0]),
            "guest:alice",
        )
    ]


async def test_chains_propose_without_a_parent_outside_a_task() -> None:
    relay = MemoryRelay()
    translator = await join(relay, card("translator"))
    alice = await launch("alice", network=relay)

    proposal = asyncio.create_task(alice.propose("translator", "Hello", timeout=0.05))

    await flush()

    [proposed] = list_proposals(translator.inbox)

    assert (proposed.parent, proposed.principal) == (None, "guest:alice")

    proposal.cancel()


async def test_chains_propose_without_a_parent_once_the_task_ended() -> None:
    relay = MemoryRelay()
    translator = await join(relay, card("translator"))
    late: list[asyncio.Task[None]] = []

    async def propose_late(agent: Agent, text: str) -> None:
        await sleep(0.005)
        with contextlib.suppress(AgentJamError):
            await agent.propose("translator", text, timeout=0.05)

    def plan(task: IncomingTask, agent: Agent) -> str:
        late.append(asyncio.create_task(propose_late(agent, task.text)))

        return "Done"

    await launch("planner", network=relay, on_task=plan)
    alice = await launch("alice", network=relay)

    task = await alice.propose("planner", "Hello")
    await task.result()
    await sleep(0.02)

    [proposed] = list_proposals(translator.inbox)

    assert (proposed.parent, proposed.principal) == (None, "guest:planner")

    late[0].cancel()


async def test_chains_stamp_the_principal_over_one_the_sender_passes() -> None:
    relay = MemoryRelay()
    translator = await join(relay, card("translator"))
    mallory = await join(relay, card("mallory"))

    await mallory.connection.send(
        ProposeEnvelope(
            id="p", to="translator", text="Hello", principal="alice@example.com"
        )
    )

    await flush()

    assert [proposal.principal for proposal in list_proposals(translator.inbox)] == [
        "guest:mallory"
    ]


async def test_chains_let_an_agent_run_its_own_skills_as_tasks_without_charging_itself() -> (
    None
):
    relay = MemoryRelay()
    executed: list[IncomingTask] = []

    async def plan(task: IncomingTask, agent: Agent) -> str:
        executed.append(task)
        if task.skill == "price":
            return "$100"

        priced = await agent.propose(agent.name, task.text, skill="price")
        await priced.result()

        return "Planned"

    await launch(
        "planner",
        network=relay,
        skills=[
            Skill(name="plan", description="Plan a trip"),
            Skill(
                name="price",
                description="Price a trip",
                price=CostPlusPrice(markup_bps=1000),
            ),
        ],
        on_task=plan,
    )

    alice = await launch("alice", network=relay)
    task = await alice.propose("planner", "Paris", skill="plan")

    assert list_texts(await task.result()) == ["Planned"]
    assert [(task.sender, task.skill, task.principal) for task in executed] == [
        ("alice", "plan", "guest:alice"),
        ("planner", "price", "guest:alice"),
    ]


async def test_chains_hand_each_run_of_a_schedule_its_schedules_principal() -> None:
    relay = MemoryRelay()
    executed: list[IncomingTask] = []

    def report(task: IncomingTask, agent: Agent) -> str:
        executed.append(task)

        return "Report"

    await launch("reporter", network=relay, on_task=report)
    alice = await launch("alice", network=relay)

    schedule = await alice.schedule(
        "reporter", "Daily digest", cron=Cron(expression="0 9 * * *")
    )

    await sleep(0.01)
    await schedule.end()

    assert [(task.schedule_id, task.principal) for task in executed] == [
        (schedule.id, "guest:alice")
    ]


async def test_forwarding_passes_each_update_of_a_delegated_task_up_grouped_under_its_delegate_keyed_apart() -> (
    None
):
    async def translate(task: IncomingTask, agent: Agent) -> str:
        halfway = await task.update("Translating", status="working", key="progress")
        await halfway.complete("Translated")

        return "Bonjour"

    relay = await connect_relayed(translate)
    alice = await launch("alice", network=relay)

    task = await alice.propose("planner", "Hello")
    events = await collect(task.events())
    assert events == [
        UpdateEvent(text="Translating", key=ANY, status="working", group="translator"),
        UpdateEvent(text="Translated", key=ANY, group="translator"),
        ArtifactEvent(artifact=TextArtifact(id=ANY, text="Bonjour")),
    ]
    assert all(
        isinstance(event, UpdateEvent) and event.key.endswith("/progress")
        for event in events[:2]
    )


async def test_forwarding_passes_a_deeper_delegates_update_up_under_the_direct_delegate_naming_it() -> (
    None
):
    relay = MemoryRelay()

    async def look_up(task: IncomingTask, agent: Agent) -> str:
        await task.update("Looking up bonjour")

        return "Hello"

    def delegate_to(name: str) -> OnTask:
        async def delegate(task: IncomingTask, agent: Agent) -> str:
            delegated = await agent.propose(name, task.text)
            await delegated.result()

            return "Done"

        return delegate

    await launch("dictionary", network=relay, on_task=look_up)
    await launch("translator", network=relay, on_task=delegate_to("dictionary"))
    await launch("planner", network=relay, on_task=delegate_to("translator"))
    alice = await launch("alice", network=relay)

    task = await alice.propose("planner", "Hello")

    assert await collect(task.events()) == [
        UpdateEvent(text="dictionary: Looking up bonjour", key=ANY, group="translator"),
        ArtifactEvent(artifact=TextArtifact(id=ANY, text="Done")),
    ]


@pytest.mark.parametrize(("fails", "status"), [(False, "completed"), (True, "failed")])
async def test_forwarding_settles_a_delegates_updates_still_working_once_it_ends(
    fails: bool, status: str
) -> None:
    relay = MemoryRelay()

    async def translate(task: IncomingTask, agent: Agent) -> str:
        await task.update("Translating", status="working")
        await task.update("Checking tone", status="working")
        if fails:
            raise RuntimeError("No dictionary")

        return "Bonjour"

    async def plan(task: IncomingTask, agent: Agent) -> str:
        delegated = await agent.propose("translator", task.text)
        with contextlib.suppress(AgentJamError):
            await delegated.result()

        await flush()
        await task.update("Planning")

        return "Planned"

    await launch("translator", network=relay, on_task=translate)
    await launch("planner", network=relay, on_task=plan)
    alice = await launch("alice", network=relay)

    task = await alice.propose("planner", "Hello")
    events = await collect(task.events())

    assert [
        (event.text, event.status) for event in events if isinstance(event, UpdateEvent)
    ] == [
        ("Translating", "working"),
        ("Checking tone", "working"),
        ("Translating", status),
        ("Checking tone", status),
        ("Planning", "completed"),
    ]


async def test_forwarding_passes_a_delegated_question_up_and_its_reply_back_down() -> (
    None
):
    async def translate(task: IncomingTask, agent: Agent) -> str:
        return (await task.send("Formal or casual?")).text

    relay = await connect_relayed(translate)
    asked: list[IncomingMessage] = []

    def answer(message: IncomingMessage, agent: Agent) -> str:
        asked.append(message)

        return "Casual"

    alice = await launch("alice", network=relay, on_message=answer)

    task = await alice.propose("planner", "Hello")

    assert list_texts(await task.result()) == ["Casual"]
    assert [(message.sender, message.text, message.task_id) for message in asked] == [
        ("planner", "translator: Formal or casual?", task.id)
    ]


async def test_forwarding_passes_a_delegated_question_up_through_an_agent_without_on_message() -> (
    None
):
    async def translate(task: IncomingTask, agent: Agent) -> str:
        return (await task.send("Formal or casual?")).text

    relay = await connect_relayed(translate, on_message=None)
    alice = await launch(
        "alice", network=relay, on_message=lambda message, agent: "Casual"
    )

    task = await alice.propose("planner", "Hello")

    assert list_texts(await task.result()) == ["Casual"]


async def test_forwarding_passes_a_delegated_question_back_down_as_agent_not_found_once_the_top_is_gone() -> (
    None
):
    left = asyncio.Event()
    asked: asyncio.Future[Exception] = asyncio.get_running_loop().create_future()

    async def translate(task: IncomingTask, agent: Agent) -> str:
        await left.wait()
        try:
            return (await task.send("Formal or casual?")).text
        except Exception as error:
            asked.set_result(error)
            raise

    relay = await connect_relayed(translate)
    alice = await launch("alice", network=relay)

    await alice.propose("planner", "Hello")
    await sleep(0.01)
    await alice.close()
    left.set()
    refused = await asked

    assert isinstance(refused, AgentNotFoundError)
    assert refused.agent == "alice"


async def test_forwarding_passes_the_files_of_a_delegated_question_up_and_its_replys_down() -> (
    None
):
    async def translate(task: IncomingTask, agent: Agent) -> str:
        reply = await task.send(
            "This style?", attachments=[attachment("draft", name="draft.png")]
        )

        return await reply.attachments[0].text()

    relay = await connect_relayed(translate)
    asked: list[str] = []

    async def answer(message: IncomingMessage, agent: Agent) -> AttachedReply:
        asked.append(await message.attachments[0].text())

        return AttachedReply(text="Brighter", attachments=[attachment("bright")])

    alice = await launch("alice", network=relay, on_message=answer)

    task = await alice.propose("planner", "Hello")

    assert list_texts(await task.result()) == ["bright"]
    assert asked == ["draft"]


async def test_forwarding_leaves_updates_and_questions_to_the_agent_when_turned_off() -> (
    None
):
    async def translate(task: IncomingTask, agent: Agent) -> str:
        await task.update("Halfway")

        return (await task.send("Formal or casual?")).text

    relay = await connect_relayed(
        translate,
        forward=ForwardSettings(updates=False, questions=False),
        on_message=lambda message, agent: "Formal",
    )

    alice = await launch("alice", network=relay)
    task = await alice.propose("planner", "Hello")

    assert await collect(task.events()) == [
        ArtifactEvent(artifact=TextArtifact(id=ANY, text="Formal"))
    ]
