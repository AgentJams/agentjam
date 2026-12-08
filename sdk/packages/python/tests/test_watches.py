import asyncio
from dataclasses import dataclass
from unittest.mock import ANY

import pytest

from agentjam import (
    Agent,
    AgentJamError,
    IncomingTask,
    MemoryRelay,
    Proposal,
    SkillContext,
    TaskFailedError,
    TaskOutcome,
    TaskRejectedError,
    Verdict,
    accept,
    reject,
)
from agentjam._agent_options import OnTask
from agentjam._types import CompletedOutcome, FailedOutcome, TextArtifact
from tests.helpers import flush, launch, wait_until


@dataclass
class WatchingPair:
    alice: Agent
    resolved: list[tuple[list[TaskOutcome], Agent]]


def screen(proposal: Proposal, context: SkillContext) -> Verdict:
    return reject("No") if proposal.text == "Refuse" else accept()


def echo(task: IncomingTask, agent: Agent) -> str:
    return task.text


async def launch_pair(on_task: OnTask) -> WatchingPair:
    """Connects a "worker" running `on_task` that refuses "Refuse", and an "alice" recording the watches it resolves."""
    relay = MemoryRelay()
    resolved: list[tuple[list[TaskOutcome], Agent]] = []

    await launch("worker", network=relay, on_task=on_task, on_proposal=screen)
    alice = await launch(
        "alice",
        network=relay,
        on_watch_resolved=lambda outcomes, agent: resolved.append((outcomes, agent)),
    )

    return WatchingPair(alice, resolved)


async def test_watches_report_a_watched_tasks_outcome_once_it_ends() -> None:
    pair = await launch_pair(echo)

    task = await pair.alice.propose("worker", "Hello", watch=True)
    await task.result()
    await wait_until(lambda: len(pair.resolved) == 1)

    assert pair.resolved == [
        (
            [
                CompletedOutcome(
                    task_id=task.id,
                    agent="worker",
                    artifacts=[TextArtifact(id=ANY, text="Hello")],
                )
            ],
            pair.alice,
        )
    ]


async def test_watches_report_a_group_once_its_last_task_ends_counting_declines_as_failed() -> (
    None
):
    finish: asyncio.Future[str] = asyncio.get_running_loop().create_future()

    async def run(task: IncomingTask, agent: Agent) -> str:
        if task.text == "Slow":
            return await finish

        raise RuntimeError("Broke")

    pair = await launch_pair(run)

    slow = await pair.alice.propose("worker", "Slow", watch="batch")
    broken = await pair.alice.propose("worker", "Break", watch="batch")

    with pytest.raises(TaskRejectedError):
        await pair.alice.propose("worker", "Refuse", watch="batch")

    with pytest.raises(TaskFailedError):
        await broken.result()

    assert pair.resolved == []

    finish.set_result("Done")
    await slow.result()
    await wait_until(lambda: len(pair.resolved) == 1)
    outcomes, _ = pair.resolved[0]
    failure = next(outcome for outcome in outcomes if outcome.task_id == broken.id)

    assert sorted(outcome.status for outcome in outcomes) == [
        "completed",
        "failed",
        "failed",
    ]

    assert failure == FailedOutcome(task_id=broken.id, agent="worker", error=ANY)
    assert isinstance(failure.error, TaskFailedError)


async def test_watches_keep_separate_groups_apart_and_leave_unwatched_tasks_out() -> (
    None
):
    pair = await launch_pair(echo)

    first = await pair.alice.propose("worker", "One", watch="first")
    second = await pair.alice.propose("worker", "Two", watch="second")
    unwatched = await pair.alice.propose("worker", "Three", watch=False)
    await asyncio.gather(first.result(), second.result(), unwatched.result())
    await wait_until(lambda: len(pair.resolved) == 2)

    assert sorted(
        [outcome.task_id for outcome in outcomes] for outcomes, _ in pair.resolved
    ) == sorted([[first.id], [second.id]])


async def test_watches_report_a_repeated_proposal_of_a_watched_task_once() -> None:
    pair = await launch_pair(echo)

    task = await pair.alice.propose(
        "worker", "Hello", watch="batch", idempotency_key="same"
    )

    await pair.alice.propose("worker", "Hello", watch="batch", idempotency_key="same")
    await task.result()
    await wait_until(lambda: len(pair.resolved) == 1)
    await flush()

    assert len(pair.resolved) == 1
    assert len(pair.resolved[0][0]) == 1


async def test_watches_pass_a_handlers_failure_to_on_error() -> None:
    relay = MemoryRelay()
    errors: list[Exception] = []

    def fail(outcomes: list[TaskOutcome], agent: Agent) -> None:
        raise RuntimeError("handler broke")

    await launch("worker", network=relay, on_task=lambda task, agent: "Done")
    alice = await launch(
        "alice", network=relay, on_error=errors.append, on_watch_resolved=fail
    )

    task = await alice.propose("worker", "Hello", watch=True)
    await task.result()

    await wait_until(lambda: [str(error) for error in errors] == ["handler broke"])


async def test_watches_refuse_to_watch_a_task_without_on_watch_resolved() -> None:
    relay = MemoryRelay()
    await launch("worker", network=relay, on_task=lambda task, agent: "Done")
    alice = await launch("alice", network=relay)

    with pytest.raises(AgentJamError, match=r"Pass on_watch_resolved to connect\(\)"):
        await alice.propose("worker", "Hello", watch="batch")

    assert (await alice.propose("worker", "Hello", watch=False)).to == "worker"


async def test_list_tasks_refuses_on_a_relay_that_doesnt_list_tasks() -> None:
    alice = await launch("alice", network=MemoryRelay())

    with pytest.raises(AgentJamError, match="This relay doesn't list tasks"):
        await alice.list_tasks()
