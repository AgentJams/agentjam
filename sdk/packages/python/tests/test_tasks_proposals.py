import asyncio
from datetime import UTC, datetime
from unittest.mock import ANY, Mock

import pytest

from agentjam import (
    Agent,
    AgentJamError,
    IncomingTask,
    MemoryRelay,
    Proposal,
    Skill,
    SkillContext,
    TaskCanceledError,
    TaskEvent,
    TaskFailedError,
    TaskPage,
    TaskQuery,
    TaskRejectedError,
    TaskStatus,
    TaskSummary,
    TaskUpdate,
    TimeoutError,
    UpdateStatus,
    Verdict,
    accept,
    current_task,
    reject,
)
from agentjam._protocol import (
    AcceptEnvelope,
    ArtifactEnvelope,
    CancelEnvelope,
    CompleteEnvelope,
    FailEnvelope,
    ProposeEnvelope,
    ReattachDraft,
    RejectEnvelope,
    UpdateEnvelope,
)
from agentjam._types import ArtifactEvent, TextArtifact, UpdateEvent
from tests.helpers import (
    ManualRelay,
    card,
    collect,
    drain,
    flush,
    forever,
    join,
    launch,
    list_texts,
    sleep,
    take_first,
    wait_until,
)

OFFER = ProposeEnvelope(id="p", sender="alice", to="worker", text="Go")

OPEN_STATUSES: list[TaskStatus] = ["proposed", "requires_action", "working"]


async def report_progress() -> None:
    if (task := current_task()) is not None:
        await task.update("Halfway")


def construct_summary(id: str, status: TaskStatus) -> TaskSummary:
    return TaskSummary(
        id=id,
        agent="bob",
        status=status,
        text="Report",
        has_result=False,
        unread=status != "working",
        created_at=datetime.now(UTC),
    )


def construct_reattach(task_id: str) -> ReattachDraft:
    return ReattachDraft.model_construct(id=ANY, to="bob", task_id=task_id)


async def test_propose_resolves_with_the_task_the_executor_runs_once_accepted() -> None:
    relay = MemoryRelay()
    executed: list[IncomingTask] = []

    def translate(task: IncomingTask, agent: Agent) -> str:
        executed.append(task)

        return f"Bonjour ({task.text})"

    await launch("translator", network=relay, on_task=translate)
    alice = await launch("alice", network=relay)

    task = await alice.propose("translator", "Hello")

    assert await task.result() == [TextArtifact(id=ANY, text="Bonjour (Hello)")]
    assert task.to == "translator"
    assert task.id == executed[0].id
    assert (executed[0].sender, executed[0].text, executed[0].skill) == (
        "alice",
        "Hello",
        None,
    )


async def test_propose_is_rejected_by_default_without_an_on_task_handler() -> None:
    relay = MemoryRelay()
    await launch("mute", network=relay)
    alice = await launch("alice", network=relay)

    with pytest.raises(TaskRejectedError) as rejected:
        await alice.propose("mute", "Do something")

    assert (rejected.value.agent, rejected.value.reason) == (
        "mute",
        '"mute" does not accept tasks',
    )


async def test_propose_accepts_advertised_skills_and_rejects_others_by_default() -> (
    None
):
    relay = MemoryRelay()
    await launch(
        "translator",
        skills=[Skill(name="translate", description="Translate text into French")],
        network=relay,
        on_task=lambda task, agent: task.skill or "none",
    )

    alice = await launch("alice", network=relay)

    task = await alice.propose("translator", "Hi", skill="translate")

    assert list_texts(await task.result()) == ["translate"]
    with pytest.raises(AgentJamError, match='"translator" has no "math" skill'):
        await alice.propose("translator", "Hi", skill="math")


async def test_propose_rejects_an_unadvertised_skill_before_on_proposal_sees_it() -> (
    None
):
    relay = MemoryRelay()
    on_proposal = Mock(return_value=accept())
    await launch(
        "translator",
        skills=[Skill(name="translate", description="Translate text into French")],
        network=relay,
        on_proposal=on_proposal,
        on_task=lambda task, agent: "Bonjour",
    )

    alice = await launch("alice", network=relay)

    with pytest.raises(AgentJamError, match='"translator" has no "math" skill'):
        await alice.propose("translator", "Hi", skill="math")

    on_proposal.assert_not_called()


async def test_propose_rejects_without_an_on_task_before_on_proposal_sees_it() -> None:
    relay = MemoryRelay()
    on_proposal = Mock(return_value=accept())
    await launch("mute", network=relay, on_proposal=on_proposal)
    alice = await launch("alice", network=relay)

    with pytest.raises(AgentJamError, match='"mute" does not accept tasks'):
        await alice.propose("mute", "Do something")

    on_proposal.assert_not_called()


async def test_propose_lets_on_proposal_decide_passing_it_the_proposal_and_agent() -> (
    None
):
    relay = MemoryRelay()
    proposals: list[Proposal] = []

    def decide(proposal: Proposal, context: SkillContext) -> Verdict:
        proposals.append(proposal)
        if "PDF" in proposal.text:
            return accept()

        return reject(f"{context.agent.name} only builds PDFs")

    await launch(
        "reporter",
        skills=[Skill(name="pdf", description="Builds PDF reports")],
        network=relay,
        on_proposal=decide,
        on_task=lambda task, agent: "report",
    )

    alice = await launch("alice", network=relay)

    with pytest.raises(TaskRejectedError) as rejected:
        await alice.propose("reporter", "Draw a chart")

    assert rejected.value.reason == "reporter only builds PDFs"
    assert await alice.propose("reporter", "Build a PDF", skill="pdf") is not None
    assert proposals == [
        Proposal(sender="alice", principal="guest:alice", text="Draw a chart"),
        Proposal(
            sender="alice", principal="guest:alice", text="Build a PDF", skill="pdf"
        ),
    ]


async def test_propose_rejects_with_the_executors_error_when_on_proposal_raises() -> (
    None
):
    relay = MemoryRelay()

    def fail(proposal: Proposal, context: SkillContext) -> Verdict:
        raise RuntimeError("policy service is down")

    await launch(
        "broken", network=relay, on_proposal=fail, on_task=lambda task, agent: "Hi"
    )

    alice = await launch("alice", network=relay)

    with pytest.raises(AgentJamError, match="policy service is down"):
        await alice.propose("broken", "Hi")


async def test_propose_cancels_a_task_accepted_after_the_proposal_timed_out() -> None:
    relay = MemoryRelay()
    executed: list[IncomingTask] = []

    async def accept_late(proposal: Proposal, context: SkillContext) -> Verdict:
        await sleep(0.03)

        return accept()

    async def run(task: IncomingTask, agent: Agent) -> None:
        executed.append(task)
        await forever()

    await launch("slow", network=relay, on_proposal=accept_late, on_task=run)
    alice = await launch("alice", network=relay, timeout=0.01)

    with pytest.raises(TimeoutError):
        await alice.propose("slow", "Hi")

    await wait_until(lambda: bool(executed) and executed[0].cancellation is not None)


async def test_propose_applies_the_timeout_to_the_verdict_not_the_tasks_runtime() -> (
    None
):
    relay = MemoryRelay()

    async def work_slowly(task: IncomingTask, agent: Agent) -> str:
        await sleep(0.03)

        return "done"

    await launch("worker", network=relay, on_task=work_slowly)
    alice = await launch("alice", network=relay, timeout=0.01)

    task = await alice.propose("worker", "Take your time")

    assert list_texts(await task.result()) == ["done"]


async def test_events_stream_updates_published_by_the_task_or_current_task() -> None:
    relay = MemoryRelay()

    async def work(task: IncomingTask, agent: Agent) -> str:
        await task.update("Starting")
        await report_progress()

        return "Done"

    await launch("worker", network=relay, on_task=work)
    alice = await launch("alice", network=relay)

    task = await alice.propose("worker", "Go")

    assert await collect(task.events()) == [
        UpdateEvent(text="Starting", key=ANY),
        UpdateEvent(text="Halfway", key=ANY),
        ArtifactEvent(artifact=TextArtifact(id=ANY, text="Done")),
    ]


async def test_update_handles_revise_their_update_in_place_keeping_its_key_and_group() -> (
    None
):
    relay = MemoryRelay()

    async def work(task: IncomingTask, agent: Agent) -> None:
        edit = await task.update("Editing main.ts", status="working", group="files")
        await task.update("Running tests", status="working", key="tests")
        await edit.update("Editing main.ts (2/3)")
        await edit.complete("Edited main.ts")
        await task.update("Tests failed", status="failed", key="tests")

    await launch("worker", network=relay, on_task=work)
    alice = await launch("alice", network=relay)

    task = await alice.propose("worker", "Go")
    events = await collect(task.events())
    first = events[0]

    assert isinstance(first, UpdateEvent)

    def edit(text: str, status: UpdateStatus) -> UpdateEvent:
        return UpdateEvent(text=text, key=first.key, status=status, group="files")

    def tests(text: str, status: UpdateStatus) -> UpdateEvent:
        return UpdateEvent(text=text, key="tests", status=status)

    assert events == [
        edit("Editing main.ts", "working"),
        tests("Running tests", "working"),
        edit("Editing main.ts (2/3)", "working"),
        edit("Edited main.ts", "completed"),
        tests("Tests failed", "failed"),
    ]


async def test_update_handles_send_nothing_once_their_task_ended() -> None:
    relay = MemoryRelay()
    updates: list[TaskUpdate] = []

    async def run(task: IncomingTask, agent: Agent) -> None:
        updates.append(await task.update("Editing", status="working"))

    await launch("worker", network=relay, on_task=run)
    client = await join(relay, card("client"))

    await client.connection.send(ProposeEnvelope(id="p1", to="worker", text="Go"))
    await wait_until(
        lambda: bool(client.inbox) and client.inbox[-1].type == "task.complete"
    )

    await updates[0].complete("Edited")
    await flush()

    assert [envelope.type for envelope in client.inbox] == [
        "task.accept",
        "task.update",
        "task.complete",
    ]


async def test_steps_show_working_while_they_run_then_settle_to_their_done_text() -> (
    None
):
    relay = MemoryRelay()

    async def work(task: IncomingTask, agent: Agent) -> None:
        async with task.step(
            "Reading the logs", done="Read the logs", key="logs", group="evidence"
        ):
            await flush()

        async with task.step("Checking fares", key="fares"):
            await flush()

    await launch("worker", network=relay, on_task=work)
    alice = await launch("alice", network=relay)

    task = await alice.propose("worker", "Go")

    assert await collect(task.events()) == [
        UpdateEvent(
            text="Reading the logs", key="logs", status="working", group="evidence"
        ),
        UpdateEvent(
            text="Read the logs", key="logs", status="completed", group="evidence"
        ),
        UpdateEvent(text="Checking fares", key="fares", status="working"),
        UpdateEvent(text="Checking fares", key="fares", status="completed"),
    ]


async def test_steps_fail_when_their_block_raises_and_let_the_error_through() -> None:
    relay = MemoryRelay()
    raised: list[Exception] = []

    async def work(task: IncomingTask, agent: Agent) -> None:
        try:
            async with task.step("Booking", done="Booked", key="booking"):
                raise ValueError("Sold out")
        except ValueError as error:
            raised.append(error)

    await launch("worker", network=relay, on_task=work)
    alice = await launch("alice", network=relay)

    task = await alice.propose("worker", "Go")

    assert await collect(task.events()) == [
        UpdateEvent(text="Booking", key="booking", status="working"),
        UpdateEvent(text="Booking", key="booking", status="failed"),
    ]

    assert [str(error) for error in raised] == ["Sold out"]


async def test_steps_leave_an_update_their_block_settled_as_it_is() -> None:
    relay = MemoryRelay()

    async def work(task: IncomingTask, agent: Agent) -> None:
        async with task.step(
            "Searching airlines", done="Searched airlines", key="search"
        ) as search:
            await search.complete("Found 3 offers")

    await launch("worker", network=relay, on_task=work)
    alice = await launch("alice", network=relay)

    task = await alice.propose("worker", "Go")

    assert await collect(task.events()) == [
        UpdateEvent(text="Searching airlines", key="search", status="working"),
        UpdateEvent(text="Found 3 offers", key="search", status="completed"),
    ]


async def test_events_replay_every_event_to_consumers_that_start_late() -> None:
    relay = MemoryRelay()

    async def work(task: IncomingTask, agent: Agent) -> str:
        await task.update("Working")

        return "Done"

    await launch("worker", network=relay, on_task=work)
    alice = await launch("alice", network=relay)

    task = await alice.propose("worker", "Go")
    await task.result()

    assert len(await collect(task.events())) == 2
    assert len(await collect(task.events())) == 2


def test_current_task_returns_none_outside_of_a_task() -> None:
    assert current_task() is None


async def test_events_fail_the_task_after_its_earlier_events_when_on_task_raises() -> (
    None
):
    relay = MemoryRelay()

    async def work(task: IncomingTask, agent: Agent) -> str:
        await task.update("Trying")
        raise RuntimeError("model overloaded")

    await launch("worker", network=relay, on_task=work)
    alice = await launch("alice", network=relay)
    events: list[TaskEvent] = []

    task = await alice.propose("worker", "Go")

    with pytest.raises(TaskFailedError):
        await task.result()

    with pytest.raises(AgentJamError, match="model overloaded"):
        await drain(task.events(), events)

    assert events == [UpdateEvent(text="Trying", key=ANY)]


async def test_cancel_stops_the_executor_and_rejects_the_result_and_events() -> None:
    relay = MemoryRelay()
    executed: list[IncomingTask] = []

    async def run(task: IncomingTask, agent: Agent) -> None:
        executed.append(task)
        await forever()

    await launch("worker", network=relay, on_task=run)
    alice = await launch("alice", network=relay)

    task = await alice.propose("worker", "Loop forever")
    await task.cancel("No longer needed")

    with pytest.raises(TaskCanceledError):
        await task.result()

    with pytest.raises(TaskCanceledError, match="No longer needed"):
        await collect(task.events())

    await wait_until(lambda: executed[0].cancellation is not None)
    assert isinstance(executed[0].cancellation, TaskCanceledError)


async def test_cancel_cancels_an_accepted_task_once_the_proposing_call_is_cancelled() -> (
    None
):
    relay = MemoryRelay()
    judging = asyncio.Event()
    executed: list[IncomingTask] = []

    async def accept_late(proposal: Proposal, context: SkillContext) -> Verdict:
        judging.set()
        await sleep(0.01)

        return accept()

    async def run(task: IncomingTask, agent: Agent) -> None:
        executed.append(task)
        await forever()

    await launch("worker", network=relay, on_proposal=accept_late, on_task=run)
    alice = await launch("alice", network=relay)

    proposal = asyncio.create_task(alice.propose("worker", "Loop forever"))
    await judging.wait()
    proposal.cancel()

    with pytest.raises(asyncio.CancelledError):
        await proposal

    await wait_until(lambda: bool(executed) and executed[0].cancellation is not None)


async def test_idempotency_answers_a_retried_proposal_with_the_task_it_started() -> (
    None
):
    relay = MemoryRelay()
    started: list[IncomingTask] = []

    async def run(task: IncomingTask, agent: Agent) -> None:
        started.append(task)
        await forever()

    await launch("worker", network=relay, on_task=run)
    alice = await launch("alice", network=relay)

    first = await alice.propose("worker", "Go", idempotency_key="k")
    retry = await alice.propose("worker", "Go", idempotency_key="k")

    assert retry is first
    assert len(started) == 1

    await first.cancel()


async def test_idempotency_starts_a_fresh_task_when_a_key_is_retried_after_it_ended() -> (
    None
):
    relay = MemoryRelay()
    started: list[IncomingTask] = []

    def run(task: IncomingTask, agent: Agent) -> str:
        started.append(task)

        return "done"

    await launch("worker", network=relay, on_task=run)
    alice = await launch("alice", network=relay)

    first = await alice.propose("worker", "Go", idempotency_key="k")
    await first.result()
    await flush()
    retry = await alice.propose("worker", "Go", idempotency_key="k")
    await retry.result()

    assert retry is not first
    assert [first.id, retry.id] == ["k", "k"]
    assert len(started) == 2


async def test_idempotency_remembers_the_verdict_on_a_rejected_proposal() -> None:
    relay = MemoryRelay()
    proposals: list[Proposal] = []

    def refuse(proposal: Proposal, context: SkillContext) -> Verdict:
        proposals.append(proposal)

        return reject("busy")

    await launch(
        "worker",
        network=relay,
        on_proposal=refuse,
        on_task=lambda task, agent: "done",
    )

    alice = await launch("alice", network=relay)

    for _ in range(2):
        with pytest.raises(TaskRejectedError, match="busy"):
            await alice.propose("worker", "Go", idempotency_key="k")

    assert len(proposals) == 1


async def test_idempotency_acknowledges_an_accepted_proposal_once_its_task_ended() -> (
    None
):
    relay = ManualRelay()
    finish: asyncio.Future[str] = asyncio.get_running_loop().create_future()
    await launch("worker", network=relay, on_task=lambda task, agent: finish)

    delivery = asyncio.create_task(relay.deliver(OFFER))
    await wait_until(lambda: len(relay.sent) == 1)
    await flush()

    assert not delivery.done()

    finish.set_result("done")
    await delivery

    assert [envelope.type for envelope in relay.sent] == [
        "task.accept",
        "task.artifact",
        "task.complete",
    ]


async def test_idempotency_acknowledges_a_rejected_proposal_once_its_verdict_is_sent() -> (
    None
):
    relay = ManualRelay()
    await launch("mute", network=relay)

    await relay.deliver(OFFER.model_copy(update={"to": "mute"}))

    assert len(relay.sent) == 1
    assert isinstance(verdict := relay.sent[0], RejectEnvelope)
    assert verdict.reply_to == "p"


async def test_idempotency_resumes_a_redelivered_proposal_under_the_same_id() -> None:
    before = ManualRelay()
    after = ManualRelay()
    await launch("worker", network=before, on_task=lambda task, agent: forever())
    await launch("worker", network=after, on_task=lambda task, agent: forever())

    deliveries = [
        asyncio.create_task(before.deliver(OFFER)),
        asyncio.create_task(after.deliver(OFFER)),
    ]

    await wait_until(lambda: len(before.sent) == len(after.sent) == 1)

    for relay in [before, after]:
        assert relay.sent == [
            AcceptEnvelope.model_construct(id=ANY, to="alice", reply_to="p")
        ]

    for delivery in deliveries:
        delivery.cancel()


async def test_protocol_identifies_an_accepted_task_by_the_proposal_it_answers() -> (
    None
):
    relay = ManualRelay()
    alice = await launch("alice", network=relay)

    proposal = asyncio.create_task(alice.propose("bob", "Go", idempotency_key="p"))
    await wait_until(lambda: len(relay.sent) == 1)
    await relay.deliver(AcceptEnvelope(id="a", sender="bob", to="alice", reply_to="p"))
    task = await proposal

    await relay.deliver(
        UpdateEnvelope(id="u", sender="bob", to="alice", task_id="p", text="Working")
    )

    await relay.deliver(CompleteEnvelope(id="c", sender="bob", to="alice", task_id="p"))

    assert task.id == "p"
    assert await collect(task.events()) == [UpdateEvent(text="Working", key=ANY)]


async def test_protocol_ignores_repeated_task_envelopes() -> None:
    relay = MemoryRelay()
    alice = await launch("alice", network=relay)
    bob = await join(relay, card("bob"))

    proposal = asyncio.create_task(alice.propose("bob", "Go"))
    await flush()
    proposal_id = bob.inbox[0].id
    accepted = AcceptEnvelope(id="a", to="alice", reply_to=proposal_id)
    update = UpdateEnvelope(id="u", to="alice", task_id=proposal_id, text="Working")

    await bob.connection.send(accepted)
    await bob.connection.send(accepted)
    await bob.connection.send(update)
    await bob.connection.send(update)
    await bob.connection.send(CompleteEnvelope(id="c", to="alice", task_id=proposal_id))
    task = await proposal

    assert await collect(task.events()) == [UpdateEvent(text="Working", key=ANY)]
    assert [envelope.type for envelope in bob.inbox] == ["task.propose"]


async def test_protocol_starts_over_when_the_executor_accepts_the_task_again() -> None:
    relay = MemoryRelay()
    alice = await launch("alice", network=relay)
    bob = await join(relay, card("bob"))

    proposal = asyncio.create_task(alice.propose("bob", "Go", idempotency_key="p"))
    await flush()

    def construct_chunk(id: str, chunk: str, last: bool) -> ArtifactEnvelope:
        return ArtifactEnvelope(
            id=id,
            to="alice",
            task_id="p",
            artifact_id="a",
            kind="text",
            chunk=chunk,
            last=last,
        )

    await bob.connection.send(AcceptEnvelope(id="first", to="alice", reply_to="p"))
    await bob.connection.send(construct_chunk("c1", "Half", last=False))
    await bob.connection.send(AcceptEnvelope(id="second", to="alice", reply_to="p"))
    await bob.connection.send(construct_chunk("c2", "Whole", last=True))
    await bob.connection.send(CompleteEnvelope(id="done", to="alice", task_id="p"))
    task = await proposal

    assert [event.type for event in await collect(task.events())] == [
        "delta",
        "restart",
        "artifact",
    ]

    assert list_texts(await task.result()) == ["Whole"]


async def test_protocol_discards_keyed_artifacts_and_renumbers_them_on_starting_over() -> (
    None
):
    relay = MemoryRelay()
    alice = await launch("alice", network=relay)
    bob = await join(relay, card("bob"))

    proposal = asyncio.create_task(alice.propose("bob", "Go", idempotency_key="p"))
    await flush()

    def construct_keyed(id: str, artifact_id: str, chunk: str) -> ArtifactEnvelope:
        return ArtifactEnvelope(
            id=id,
            to="alice",
            task_id="p",
            artifact_id=artifact_id,
            kind="text",
            key="report",
            chunk=chunk,
            last=True,
        )

    await bob.connection.send(AcceptEnvelope(id="first", to="alice", reply_to="p"))
    await bob.connection.send(construct_keyed("c1", "a", "Old"))
    await bob.connection.send(AcceptEnvelope(id="second", to="alice", reply_to="p"))
    await bob.connection.send(construct_keyed("c2", "b", "New"))
    await bob.connection.send(CompleteEnvelope(id="done", to="alice", task_id="p"))
    task = await proposal

    assert [event.type for event in await collect(task.events())] == [
        "artifact",
        "restart",
        "artifact",
    ]

    assert await task.result() == [
        TextArtifact(id=ANY, text="New", key="report", revision=1)
    ]


async def test_protocol_fails_an_accepted_task_that_the_restarted_executor_rejects() -> (
    None
):
    relay = MemoryRelay()
    alice = await launch("alice", network=relay)
    bob = await join(relay, card("bob"))

    proposal = asyncio.create_task(alice.propose("bob", "Go", idempotency_key="p"))
    await flush()
    await bob.connection.send(AcceptEnvelope(id="a", to="alice", reply_to="p"))
    task = await proposal
    await bob.connection.send(
        RejectEnvelope(id="r", to="alice", reply_to="p", reason="busy")
    )

    with pytest.raises(TaskRejectedError, match=r"^bob rejected the task: busy$"):
        await task.result()


async def test_protocol_cancels_progress_on_tasks_it_isnt_tracking() -> None:
    relay = MemoryRelay()
    alice = await launch("alice", network=relay)
    bob = await join(relay, card("bob"))

    proposal = asyncio.create_task(alice.propose("bob", "Go", idempotency_key="ghost"))

    await flush()
    await bob.connection.send(
        RejectEnvelope(id="r", to="alice", reply_to="ghost", reason="busy")
    )

    with pytest.raises(TaskRejectedError):
        await proposal

    await bob.connection.send(
        UpdateEnvelope(id="u", to="alice", task_id="ghost", text="Still working")
    )

    await bob.connection.send(CompleteEnvelope(id="c", to="alice", task_id="ghost"))
    await wait_until(lambda: len(bob.inbox) == 2)

    assert isinstance(cancel := bob.inbox[1], CancelEnvelope)
    assert (cancel.task_id, cancel.reason) == (
        "ghost",
        "alice is no longer tracking this task",
    )


async def test_protocol_sends_exactly_one_terminal_envelope_and_nothing_after_it() -> (
    None
):
    relay = MemoryRelay()
    executed: list[IncomingTask] = []

    def run(task: IncomingTask, agent: Agent) -> str:
        executed.append(task)

        return "done"

    await launch("worker", network=relay, on_task=run)
    client = await join(relay, card("client"))

    await client.connection.send(ProposeEnvelope(id="p1", to="worker", text="Go"))
    await wait_until(
        lambda: bool(client.inbox) and client.inbox[-1].type == "task.complete"
    )

    await executed[0].update("late")
    await executed[0].deliver("late artifact")
    await flush()

    assert [envelope.type for envelope in client.inbox] == [
        "task.accept",
        "task.artifact",
        "task.complete",
    ]


async def test_protocol_ignores_task_envelopes_from_anyone_but_the_executor() -> None:
    relay = ManualRelay()
    alice = await launch("alice", network=relay)

    proposal = asyncio.create_task(alice.propose("worker", "Go", idempotency_key="p"))
    await wait_until(lambda: len(relay.sent) == 1)
    await relay.deliver(
        AcceptEnvelope(id="a", sender="worker", to="alice", reply_to="p")
    )

    task = await proposal
    await relay.deliver(
        UpdateEnvelope(
            id="forged", sender="mallory", to="alice", task_id="p", text="forged"
        )
    )

    await relay.deliver(
        CompleteEnvelope(id="forged", sender="mallory", to="alice", task_id="p")
    )

    events: list[TaskEvent] = []
    await task.cancel()

    with pytest.raises(TaskCanceledError):
        await drain(task.events(), events)

    assert events == []


async def test_protocol_ignores_cancels_from_anyone_but_the_requester() -> None:
    relay = ManualRelay()
    executed: list[IncomingTask] = []

    async def run(task: IncomingTask, agent: Agent) -> None:
        executed.append(task)
        await forever()

    await launch("worker", network=relay, on_task=run)

    delivery = asyncio.create_task(relay.deliver(OFFER))
    await wait_until(lambda: bool(executed))
    await relay.deliver(
        CancelEnvelope(id="x", sender="mallory", to="worker", task_id="p")
    )

    await flush()

    assert executed[0].cancellation is None

    delivery.cancel()


async def test_protocol_stops_the_task_with_the_code_the_relay_canceled_it_for() -> (
    None
):
    relay = ManualRelay()
    executed: list[IncomingTask] = []

    async def run(task: IncomingTask, agent: Agent) -> None:
        executed.append(task)
        await forever()

    await launch("worker", network=relay, on_task=run)

    delivery = asyncio.create_task(relay.deliver(OFFER))
    await wait_until(lambda: bool(executed))
    await relay.deliver(
        CancelEnvelope(
            id="x",
            sender="alice",
            to="worker",
            task_id="p",
            reason="The task's charge reached the requester's max_price_cents",
            code="max_price_reached",
        )
    )

    assert isinstance(canceled := executed[0].cancellation, TaskCanceledError)
    assert (str(canceled), canceled.code) == (
        "The task's charge reached the requester's max_price_cents",
        "max_price_reached",
    )

    await delivery


async def test_close_fails_running_tasks_when_the_executor_disconnects() -> None:
    relay = MemoryRelay()
    worker = await launch(
        "worker", network=relay, on_task=lambda task, agent: forever()
    )

    alice = await launch("alice", network=relay)

    task = await alice.propose("worker", "Go")
    await worker.close()

    with pytest.raises(TaskFailedError, match="worker disconnected"):
        await task.result()


async def test_close_fails_outgoing_tasks_when_the_executors_connection_drops() -> None:
    relay = MemoryRelay()
    alice = await launch("alice", network=relay)
    bob = await join(relay, card("bob"))

    proposal = asyncio.create_task(alice.propose("bob", "Go"))
    await flush()
    await bob.connection.send(
        AcceptEnvelope(id="a", to="alice", reply_to=bob.inbox[0].id)
    )

    task = await proposal
    await bob.connection.close()

    with pytest.raises(TaskFailedError, match=r"^bob disconnected$"):
        await task.result()


async def test_close_runs_a_task_whose_requester_left_before_it_was_accepted() -> None:
    relay = MemoryRelay()
    errors: list[Exception] = []
    started: list[IncomingTask] = []

    async def accept_late(proposal: Proposal, context: SkillContext) -> Verdict:
        await sleep(0.01)

        return accept()

    def run(task: IncomingTask, agent: Agent) -> str:
        started.append(task)

        return "done"

    await launch(
        "worker",
        network=relay,
        on_error=errors.append,
        on_proposal=accept_late,
        on_task=run,
    )

    client = await join(relay, card("client"))

    await client.connection.send(ProposeEnvelope(id="p1", to="worker", text="Go"))
    await client.connection.close()
    await wait_until(lambda: bool(started))
    await flush()

    assert errors == []


async def test_close_keeps_incoming_tasks_running_when_the_requester_drops() -> None:
    relay = MemoryRelay()
    executed: list[IncomingTask] = []

    async def run(task: IncomingTask, agent: Agent) -> None:
        executed.append(task)
        await forever()

    await launch("worker", network=relay, on_task=run)
    client = await join(relay, card("client"))

    await client.connection.send(ProposeEnvelope(id="p1", to="worker", text="Go"))
    await wait_until(lambda: bool(executed))
    await client.connection.close()
    await flush()

    assert executed[0].cancellation is None


async def test_close_keeps_outgoing_tasks_running_when_the_requester_disconnects() -> (
    None
):
    relay = MemoryRelay()
    errors: list[Exception] = []
    finish: asyncio.Future[str] = asyncio.get_running_loop().create_future()
    executed: list[IncomingTask] = []

    async def run(task: IncomingTask, agent: Agent) -> str:
        executed.append(task)

        return await finish

    await launch("worker", network=relay, on_error=errors.append, on_task=run)
    alice = await launch("alice", network=relay)

    task = await alice.propose("worker", "Go")
    await wait_until(lambda: bool(executed))
    await alice.close()

    with pytest.raises(
        AgentJamError, match=r"alice disconnected\. The task keeps running"
    ):
        await task.result()

    finish.set_result("done")
    await flush()

    assert executed[0].cancellation is None
    assert errors == []


async def test_collect_reattaches_earlier_sessions_tasks_and_replays_what_they_sent() -> (
    None
):
    queries: list[TaskQuery] = []

    async def list_tasks(query: TaskQuery) -> TaskPage:
        queries.append(query)
        if query.unread:
            return TaskPage(
                tasks=[
                    construct_summary("done", "completed"),
                    construct_summary("dropped", "canceled"),
                ]
            )

        return TaskPage(tasks=[construct_summary("open", "working")])

    relay = ManualRelay(tasks=list_tasks)
    alice = await launch("alice", network=relay)

    opened, done, dropped = await alice.collect()

    assert TaskQuery(statuses=OPEN_STATUSES, limit=100) in queries
    assert TaskQuery(unread=True, limit=100) in queries
    assert relay.sent == [
        construct_reattach("open"),
        construct_reattach("done"),
        construct_reattach("dropped"),
    ]

    await relay.deliver(
        AcceptEnvelope(id="a", sender="bob", to="alice", reply_to="open")
    )

    await relay.deliver(
        UpdateEnvelope(id="u", sender="bob", to="alice", task_id="open", text="halfway")
    )

    await relay.deliver(
        CompleteEnvelope(id="c", sender="bob", to="alice", task_id="done")
    )

    await relay.deliver(
        FailEnvelope(
            id="f",
            sender="bob",
            to="alice",
            task_id="dropped",
            error="The task ended as canceled",
        )
    )

    assert await take_first(opened.events()) == UpdateEvent(text="halfway", key=ANY)
    assert await done.result() == []
    with pytest.raises(TaskFailedError, match="ended as canceled"):
        await dropped.result()


async def test_collect_pages_through_every_task_and_leaves_the_followed_ones_alone() -> (
    None
):
    async def list_tasks(query: TaskQuery) -> TaskPage:
        if query.unread:
            return TaskPage(tasks=[])

        if query.cursor:
            return TaskPage(tasks=[construct_summary("older", "working")])

        followed = construct_summary(relay.sent[0].id, "working")

        return TaskPage(tasks=[followed], next="page-2")

    relay = ManualRelay(tasks=list_tasks)
    alice = await launch("alice", network=relay)

    proposal = asyncio.create_task(alice.propose("bob", "Report"))
    await wait_until(lambda: len(relay.sent) == 1)
    await relay.deliver(
        AcceptEnvelope(id="a", sender="bob", to="alice", reply_to=relay.sent[0].id)
    )

    followed = await proposal

    collected = await alice.collect()

    assert [task.id for task in collected] == ["older"]
    assert followed not in collected
    assert relay.sent[1:] == [construct_reattach("older")]


async def test_collect_refuses_on_a_relay_that_doesnt_list_tasks() -> None:
    alice = await launch("alice", network=MemoryRelay())

    with pytest.raises(AgentJamError, match="This relay doesn't list tasks"):
        await alice.collect()
