import asyncio
import contextlib
from dataclasses import dataclass
from typing import Any

import pytest

from agentjam import (
    Agent,
    Connection,
    Cron,
    IncomingTask,
    MemoryRelay,
    ReassignedError,
    SessionEvents,
    SessionOptions,
    Skill,
    TaskFailedError,
    create,
)
from agentjam._agent_options import OnTask
from agentjam._protocol import (
    AcceptEnvelope,
    ArtifactEnvelope,
    CancelEnvelope,
    CompleteEnvelope,
    DelegatedTask,
    FailEnvelope,
    ProposeEnvelope,
    ReattachDraft,
    RecurEnvelope,
    UpdateEnvelope,
)
from agentjam._relay.base import Draft, Receiver
from agentjam._utils import resolve_value
from tests.helpers import (
    ExtendedConnection,
    FakeClock,
    ManualRelay,
    deliver_soon,
    forever,
    launch,
    launched,
    list_texts,
    sleep,
    wait_until,
)

TRANSLATE = Skill(name="translate", description="Translates a text", resumable=True)


def describe_attempt(task: IncomingTask, agent: Agent) -> str:
    return f"Attempt {task.attempt}, {'resumed' if task.resumed else 'fresh'}"


async def hold_forever(task: IncomingTask, agent: Agent) -> None:
    await forever()


class TaskRecorder:
    """Records each task it's handed, then answers it through `handle`."""

    def __init__(self, handle: OnTask) -> None:
        self.tasks: list[IncomingTask] = []
        self._handle = handle

    async def __call__(self, task: IncomingTask, agent: Agent) -> Any:
        self.tasks.append(task)

        return await resolve_value(self._handle(task, agent))


def construct_resumed(**fields: Any) -> ProposeEnvelope:
    return ProposeEnvelope(
        **{
            "id": "t",
            "sender": "alice",
            "to": "bob",
            "text": "Translate",
            "skill": "translate",
            "resumed": True,
            "attempt": 2,
            **fields,
        }
    )


PROPOSED = ProposeEnvelope(
    id="t", sender="alice", to="bob", text="Translate", skill="translate"
)


def construct_recurred(**fields: Any) -> RecurEnvelope:
    return RecurEnvelope(
        **{
            "id": "s:1:recur",
            "sender": "alice",
            "to": "bob",
            "schedule_id": "s",
            "task_id": "s:1",
            "run": 1,
            "text": "Translate",
            "skill": "translate",
            **fields,
        }
    )


def is_task_traffic(envelope: Draft) -> bool:
    return envelope.type.startswith("task.") or envelope.type == "message"


class ReassigningRelay(ManualRelay):
    """A manual relay that refuses every task envelope and message as reassigned once `reassigned` is set."""

    def __init__(self) -> None:
        super().__init__()
        self.reassigned = False

    async def connect(
        self,
        name: str,
        receive: Receiver,
        events: SessionEvents | None = None,
        options: SessionOptions | None = None,
    ) -> Connection:
        connection = await super().connect(name, receive, events, options)

        async def send(envelope: Draft) -> None:
            if self.reassigned and is_task_traffic(envelope):
                raise ReassignedError("Task t moved to another session")

            await connection.send(envelope)

        refusing: Connection = ExtendedConnection(connection, {"send": send})

        return refusing


@dataclass
class LaunchedBob:
    relay: ReassigningRelay
    bob: Agent
    errors: list[Exception]

    def list_types(self) -> list[str]:
        return [draft.type for draft in self.relay.sent]


async def launch_bob(on_task: OnTask) -> LaunchedBob:
    """Connects "bob" with a resumable skill to a relay the test drives by hand."""
    relay = ReassigningRelay()
    errors: list[Exception] = []
    bob = await launch(
        "bob",
        network=relay,
        skills=[TRANSLATE],
        on_task=on_task,
        on_error=errors.append,
    )

    return LaunchedBob(relay, bob, errors)


async def test_runs_a_resumed_task_without_a_verdict_telling_it_which_attempt_it_is() -> (
    None
):
    launched_bob = await launch_bob(describe_attempt)

    deliver_soon(launched_bob.relay, construct_resumed())

    await wait_until(lambda: "task.complete" in launched_bob.list_types())
    assert "task.accept" not in launched_bob.list_types()
    assert any(
        isinstance(draft, ArtifactEnvelope) and draft.task_id == "t"
        for draft in launched_bob.relay.sent
    )


async def test_numbers_a_fresh_tasks_first_attempt_1() -> None:
    seen: asyncio.Future[IncomingTask] = asyncio.get_running_loop().create_future()

    def see(task: IncomingTask, agent: Agent) -> str:
        seen.set_result(task)

        return "done"

    launched_bob = await launch_bob(see)

    deliver_soon(launched_bob.relay, PROPOSED)

    task = await seen
    assert task.attempt == 1
    assert task.resumed is False


async def test_ignores_a_repeat_of_an_attempt_its_already_running() -> None:
    on_task = TaskRecorder(hold_forever)
    launched_bob = await launch_bob(on_task)

    deliver_soon(launched_bob.relay, construct_resumed())
    deliver_soon(launched_bob.relay, construct_resumed())
    await sleep(0.01)

    assert len(on_task.tasks) == 1


async def test_abandons_an_older_attempt_for_a_later_one_aborting_it_as_reassigned() -> (
    None
):
    on_task = TaskRecorder(hold_forever)
    launched_bob = await launch_bob(on_task)

    deliver_soon(launched_bob.relay, construct_resumed())
    await wait_until(lambda: len(on_task.tasks) == 1)
    deliver_soon(launched_bob.relay, construct_resumed(attempt=3))
    await wait_until(lambda: len(on_task.tasks) == 2)

    older, later = on_task.tasks
    assert isinstance(older.cancellation, ReassignedError)
    assert later.attempt == 3


async def test_follows_the_children_a_resumed_task_delegated_handing_them_back() -> (
    None
):
    lookup: asyncio.Future[list[str]] = asyncio.get_running_loop().create_future()

    async def look_up(task: IncomingTask, agent: Agent) -> str:
        child = await agent.propose("carol", "Look it up", idempotency_key="c1")
        lookup.set_result(list_texts(await child.result()))

        return "done"

    launched_bob = await launch_bob(look_up)
    relay = launched_bob.relay

    deliver_soon(
        relay, construct_resumed(children=[DelegatedTask(to="carol", id="c1")])
    )

    await wait_until(
        lambda: any(
            isinstance(draft, ReattachDraft)
            and (draft.to, draft.task_id) == ("carol", "c1")
            for draft in relay.sent
        )
    )

    await relay.deliver(
        UpdateEnvelope(id="u1", sender="carol", to="bob", task_id="c1", text="Halfway")
    )
    await relay.deliver(
        AcceptEnvelope(id="a1", sender="carol", to="bob", reply_to="c1")
    )
    await relay.deliver(
        ArtifactEnvelope(
            id="r1",
            sender="carol",
            to="bob",
            task_id="c1",
            artifact_id="x",
            kind="text",
            chunk="the glossary",
            last=True,
        )
    )
    await relay.deliver(
        CompleteEnvelope(id="c", sender="carol", to="bob", task_id="c1")
    )

    assert await lookup == ["the glossary"]
    assert "task.cancel" not in launched_bob.list_types()


async def test_leaves_a_resumable_task_for_another_session_when_it_closes() -> None:
    launched_bob = await launch_bob(hold_forever)
    relay = launched_bob.relay
    deliver_soon(relay, construct_resumed())
    deliver_soon(
        relay, ProposeEnvelope(id="u", sender="alice", to="bob", text="Proofread")
    )
    await wait_until(lambda: "task.accept" in launched_bob.list_types())

    await launched_bob.bob.close()

    failed = [draft for draft in relay.sent if isinstance(draft, FailEnvelope)]
    assert [draft.task_id for draft in failed] == ["u"]


async def test_runs_a_resumed_run_as_its_attempt_following_the_tasks_it_delegated() -> (
    None
):
    launched_bob = await launch_bob(describe_attempt)
    relay = launched_bob.relay

    deliver_soon(
        relay,
        construct_recurred(
            resumed=True, attempt=2, children=[DelegatedTask(to="carol", id="c1")]
        ),
    )

    await wait_until(lambda: "task.complete" in launched_bob.list_types())
    assert any(
        isinstance(draft, ReattachDraft)
        and (draft.to, draft.task_id) == ("carol", "c1")
        for draft in relay.sent
    )
    assert any(
        isinstance(draft, ArtifactEnvelope)
        and (draft.task_id, draft.chunk) == ("s:1", "Attempt 2, resumed")
        for draft in relay.sent
    )


async def test_abandons_the_fresh_run_its_running_for_the_resumed_one_aborting_it_as_reassigned() -> (
    None
):
    on_task = TaskRecorder(hold_forever)
    launched_bob = await launch_bob(on_task)

    deliver_soon(launched_bob.relay, construct_recurred())
    await wait_until(lambda: len(on_task.tasks) == 1)
    deliver_soon(launched_bob.relay, construct_recurred(resumed=True, attempt=2))
    await wait_until(lambda: len(on_task.tasks) == 2)

    fresh, resumed = on_task.tasks
    assert fresh.attempt == 1
    assert isinstance(fresh.cancellation, ReassignedError)
    assert (resumed.attempt, resumed.resumed) == (2, True)


async def test_ignores_a_repeat_of_a_resumed_runs_attempt_its_already_running() -> None:
    on_task = TaskRecorder(hold_forever)
    launched_bob = await launch_bob(on_task)

    deliver_soon(launched_bob.relay, construct_recurred(resumed=True, attempt=2))
    deliver_soon(launched_bob.relay, construct_recurred(resumed=True, attempt=2))
    await sleep(0.01)

    assert len(on_task.tasks) == 1


async def test_leaves_a_run_of_a_resumable_skill_for_another_session_when_it_closes() -> (
    None
):
    on_task = TaskRecorder(hold_forever)
    launched_bob = await launch_bob(on_task)
    deliver_soon(launched_bob.relay, construct_recurred())
    await wait_until(lambda: len(on_task.tasks) == 1)

    await launched_bob.bob.close()

    assert "task.fail" not in launched_bob.list_types()
    assert on_task.tasks[0].handed_over


async def test_aborts_a_task_as_reassigned_once_the_relay_refuses_its_update() -> None:
    gate = asyncio.Event()
    refusal: asyncio.Future[Exception | None] = (
        asyncio.get_running_loop().create_future()
    )
    seen: asyncio.Future[IncomingTask] = asyncio.get_running_loop().create_future()

    async def update(task: IncomingTask, agent: Agent) -> str:
        seen.set_result(task)
        await gate.wait()
        try:
            await task.update("Halfway")
            refusal.set_result(None)
        except Exception as error:
            refusal.set_result(error)

        return "done"

    launched_bob = await launch_bob(update)
    relay = launched_bob.relay

    deliver_soon(relay, construct_resumed())
    task = await seen
    before = len(relay.sent)
    relay.reassigned = True
    gate.set()

    assert isinstance(await refusal, ReassignedError)

    await wait_until(lambda: task.cancellation is not None)
    assert isinstance(task.cancellation, ReassignedError)

    await sleep(0.01)
    assert relay.sent[before:] == []
    assert launched_bob.errors == []


async def test_sends_nothing_more_for_a_task_once_the_relay_refuses_an_artifact() -> (
    None
):
    gate = asyncio.Event()

    async def draft(task: IncomingTask, agent: Agent) -> str:
        await gate.wait()
        with contextlib.suppress(Exception):
            await task.deliver("A draft")

        return "The translation"

    launched_bob = await launch_bob(draft)

    deliver_soon(launched_bob.relay, construct_resumed())
    await sleep(0.01)
    launched_bob.relay.reassigned = True
    gate.set()
    await sleep(0.01)

    assert "task.complete" not in launched_bob.list_types()
    assert "task.fail" not in launched_bob.list_types()
    assert launched_bob.errors == []


async def test_abandons_a_task_whose_question_the_relay_refuses_as_moved() -> None:
    seen: asyncio.Future[IncomingTask] = asyncio.get_running_loop().create_future()
    asked: asyncio.Future[Exception | None] = asyncio.get_running_loop().create_future()

    async def ask(task: IncomingTask, agent: Agent) -> str:
        seen.set_result(task)
        await sleep(0.01)
        try:
            await task.send("Formal or casual?")
            asked.set_result(None)
        except Exception as error:
            asked.set_result(error)

        return "done"

    launched_bob = await launch_bob(ask)

    deliver_soon(launched_bob.relay, construct_resumed())
    task = await seen
    launched_bob.relay.reassigned = True

    assert isinstance(await asked, ReassignedError)

    await wait_until(lambda: isinstance(task.cancellation, ReassignedError))


async def test_aborts_a_fresh_task_the_same_way_once_it_moved() -> None:
    seen: asyncio.Future[IncomingTask] = asyncio.get_running_loop().create_future()

    async def wait(task: IncomingTask, agent: Agent) -> None:
        seen.set_result(task)
        await forever()

    launched_bob = await launch_bob(wait)

    deliver_soon(launched_bob.relay, PROPOSED)
    task = await seen
    await wait_until(lambda: "task.accept" in launched_bob.list_types())
    launched_bob.relay.reassigned = True

    with pytest.raises(ReassignedError):
        await task.update("Halfway")

    assert isinstance(task.cancellation, ReassignedError)


async def test_handed_over_is_set_on_an_attempt_a_later_one_replaced() -> None:
    on_task = TaskRecorder(hold_forever)
    launched_bob = await launch_bob(on_task)

    deliver_soon(launched_bob.relay, construct_resumed())
    await wait_until(lambda: len(on_task.tasks) == 1)
    deliver_soon(launched_bob.relay, construct_resumed(attempt=3))
    await wait_until(lambda: len(on_task.tasks) == 2)

    assert [task.handed_over for task in on_task.tasks] == [True, False]


async def test_handed_over_is_set_by_finally_on_a_resumable_task_close_leaves() -> None:
    handed_over: dict[str, bool] = {}

    async def hold(task: IncomingTask, agent: Agent) -> None:
        try:
            await forever()
        finally:
            handed_over[task.id] = task.handed_over

    launched_bob = await launch_bob(hold)
    relay = launched_bob.relay
    deliver_soon(relay, construct_resumed())
    deliver_soon(
        relay, ProposeEnvelope(id="u", sender="alice", to="bob", text="Proofread")
    )
    await wait_until(lambda: "task.accept" in launched_bob.list_types())

    await launched_bob.bob.close()
    await wait_until(lambda: len(handed_over) == 2)

    assert handed_over == {"t": True, "u": False}


async def test_handed_over_is_set_once_the_relay_refuses_an_update_as_reassigned() -> (
    None
):
    seen: asyncio.Future[IncomingTask] = asyncio.get_running_loop().create_future()

    async def hold(task: IncomingTask, agent: Agent) -> None:
        seen.set_result(task)
        await forever()

    launched_bob = await launch_bob(hold)
    deliver_soon(launched_bob.relay, construct_resumed())
    task = await seen
    launched_bob.relay.reassigned = True

    with contextlib.suppress(ReassignedError):
        await task.update("Halfway")

    assert task.handed_over


async def test_handed_over_stays_unset_on_a_canceled_task() -> None:
    seen: asyncio.Future[IncomingTask] = asyncio.get_running_loop().create_future()

    async def hold(task: IncomingTask, agent: Agent) -> None:
        seen.set_result(task)
        await forever()

    launched_bob = await launch_bob(hold)
    deliver_soon(launched_bob.relay, construct_resumed())
    task = await seen

    await launched_bob.relay.deliver(
        CancelEnvelope(id="c", sender="alice", to="bob", task_id="t")
    )

    assert task.cancellation is not None
    assert not task.handed_over


async def connect_bob(
    network: MemoryRelay, on_task: OnTask, skill: Skill = TRANSLATE
) -> Agent:
    """Connects another session of "bob", with resumable `skill`, creating the agent if it doesn't exist yet."""
    handle = await create("bob", skills=[skill], network=network, upsert=True)
    bob = await handle.connect(on_task=on_task)
    launched.append(bob)

    return bob


async def test_memory_relay_moves_a_task_from_a_closing_session_to_the_agents_next_one() -> (
    None
):
    network = MemoryRelay()
    started = asyncio.Event()
    handed_over: list[bool] = []

    async def hold(task: IncomingTask, agent: Agent) -> None:
        started.set()
        try:
            await forever()
        finally:
            handed_over.append(task.handed_over)

    first = await connect_bob(network, hold)
    alice = await launch("alice", network=network)

    task = await alice.propose("bob", "Translate", skill="translate")
    await started.wait()
    await first.close()
    await connect_bob(network, describe_attempt)

    assert list_texts(await task.result()) == ["Attempt 2, resumed"]
    assert handed_over == [True]


async def test_memory_relay_moves_a_task_from_a_draining_session_once_the_next_connects_refusing_the_old_attempt() -> (
    None
):
    network = MemoryRelay()
    seen: asyncio.Future[IncomingTask] = asyncio.get_running_loop().create_future()

    async def hold(task: IncomingTask, agent: Agent) -> None:
        seen.set_result(task)
        await forever()

    first = await connect_bob(network, hold)
    alice = await launch("alice", network=network)

    task = await alice.propose("bob", "Translate", skill="translate")
    old = await seen
    draining = asyncio.create_task(first.drain(deadline=1))
    await sleep(0.01)
    await connect_bob(network, describe_attempt)

    assert list_texts(await task.result()) == ["Attempt 2, resumed"]
    with pytest.raises(ReassignedError):
        await old.update("Halfway")
    assert old.handed_over

    await draining
    await first.close()


async def test_memory_relay_sends_new_tasks_to_a_session_that_isnt_draining() -> None:
    network = MemoryRelay()
    first = await connect_bob(network, lambda task, agent: "First session")
    await connect_bob(network, lambda task, agent: "Second session")
    alice = await launch("alice", network=network)

    await first.drain(deadline=1)
    task = await alice.propose("bob", "Translate", skill="translate")

    assert list_texts(await task.result()) == ["Second session"]


async def test_memory_relay_fails_a_task_whose_session_closes_after_it_moved_3_times() -> (
    None
):
    network = MemoryRelay()
    attempts: asyncio.Queue[int] = asyncio.Queue()

    async def run_attempt(task: IncomingTask, agent: Agent) -> None:
        attempts.put_nowait(task.attempt)
        await forever()

    session = await connect_bob(network, run_attempt)
    alice = await launch("alice", network=network)

    task = await alice.propose("bob", "Translate", skill="translate")
    for attempt in (1, 2, 3):
        assert await attempts.get() == attempt
        await session.close()
        session = await connect_bob(network, run_attempt)
    assert await attempts.get() == 4
    await session.close()

    with pytest.raises(TaskFailedError, match="bob disconnected"):
        await task.result()


async def test_memory_relay_keeps_a_task_with_its_session_once_it_commits() -> None:
    network = MemoryRelay()
    committed = asyncio.Event()
    book = Skill(name="book", description="Books", resumable=True, irreversible=True)

    async def commit(task: IncomingTask, agent: Agent) -> None:
        await task.commit()
        committed.set()
        await forever()

    first = await connect_bob(network, commit, book)
    alice = await launch("alice", network=network)

    task = await alice.propose("bob", "Book", skill="book")
    await committed.wait()
    await first.close()

    with pytest.raises(TaskFailedError, match="bob disconnected"):
        await task.result()


async def test_memory_relay_moves_a_resumable_schedules_run_to_the_agents_next_session(
    clock: FakeClock,
) -> None:
    network = MemoryRelay()
    started = asyncio.Event()

    async def hold(task: IncomingTask, agent: Agent) -> None:
        started.set()
        await forever()

    first = await connect_bob(network, hold)
    alice = await launch("alice", network=network)
    schedule = await alice.schedule(
        "bob", "Translate", cron=Cron(expression="0 9 * * *"), skill="translate"
    )
    runs = aiter(schedule.runs())

    await clock.advance(60 * 60)
    await started.wait()
    await connect_bob(network, describe_attempt)
    await first.close()
    run = await anext(runs)

    assert list_texts(await run.result()) == ["Attempt 2, resumed"]


async def test_memory_relay_fails_a_task_whose_skill_isnt_resumable_once_its_session_closes() -> (
    None
):
    network = MemoryRelay()
    started = asyncio.Event()

    async def hold(task: IncomingTask, agent: Agent) -> None:
        started.set()
        await forever()

    first = await launch("bob", network=network, on_task=hold)
    alice = await launch("alice", network=network)

    task = await alice.propose("bob", "Proofread")
    await started.wait()
    await first.close()

    with pytest.raises(TaskFailedError, match="bob disconnected"):
        await task.result()
