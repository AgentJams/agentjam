import asyncio
import math
from collections.abc import AsyncIterator
from dataclasses import dataclass, replace
from typing import Protocol
from unittest.mock import ANY

import pytest

from agentjam import (
    Agent,
    AgentJamError,
    IncomingTask,
    MemoryRelay,
    OutgoingTask,
    Relay,
    Skill,
    SkillContext,
    TaskCanceledError,
    TaskCommittedError,
    TaskEndCode,
    TaskEvent,
    TaskFailedError,
    UncoveredCostError,
)
from agentjam._agent_options import OnTask
from agentjam._protocol import (
    AcceptEnvelope,
    BudgetEnvelope,
    CommitEnvelope,
    CompleteEnvelope,
    CostDraft,
    FailEnvelope,
    ProposeEnvelope,
)
from agentjam._relay.base import Draft
from agentjam._tasks import incoming
from agentjam._types import CommitEvent, CostPlusPrice, FlatPrice, TextArtifact
from tests.helpers import (
    ManualRelay,
    card,
    drain,
    flush,
    forever,
    join,
    launch,
    list_texts,
    sleep,
    wait_until,
)
from tests.scripted_relay import ScriptedRelay

OFFER = ProposeEnvelope(id="p", sender="alice", to="worker", text="Go")

COST_PLUS = Skill(
    name="research",
    description="Researches a topic",
    price=CostPlusPrice(markup_bps=2_000, min_authorized_cents=1_000),
)

PURCHASE = Skill(
    name="research",
    description="Researches a topic",
    price=COST_PLUS.price,
    irreversible=True,
)

BOOKING = Skill(name="book", description="Books a flight", irreversible=True)

SUMMARY = Skill(
    name="summarize",
    description="Summarizes a report",
    price=FlatPrice(amount_cents=500),
)


@dataclass
class CostPlusRun:
    task: IncomingTask
    relay: ManualRelay
    done: asyncio.Event
    outcome: asyncio.Task[None]

    async def finish(self) -> None:
        self.done.set()
        await self.outcome


async def work(on_task: OnTask, skill: Skill | None = None) -> Draft:
    """Runs one task of `on_task` on a fresh "worker", returning the last envelope it sent."""
    relay = ManualRelay()
    await launch(
        "worker",
        network=relay,
        on_task=on_task,
        skills=[] if skill is None else [skill],
    )

    await relay.deliver(
        OFFER.model_copy(update={"skill": None if skill is None else skill.name})
    )

    return relay.sent[-1]


async def generate_tokens(task: IncomingTask) -> AsyncIterator[str]:
    for token in ["a", "b", "c"]:
        task.increment_cost(2)
        yield token


def list_cost_reports(sent: list[Draft]) -> list[float]:
    return [envelope.cost_cents for envelope in sent if isinstance(envelope, CostDraft)]


async def start_cost_plus(
    skill: Skill, *, held_cents: float | None = None, sender: str = "alice"
) -> CostPlusRun:
    """Starts a task of `skill` on a fresh "worker", which runs until the returned run's `finish()`."""
    relay = ManualRelay()
    done = asyncio.Event()
    started: asyncio.Future[IncomingTask] = asyncio.get_running_loop().create_future()

    async def run(task: IncomingTask, agent: Agent) -> str:
        started.set_result(task)
        await done.wait()

        return "done"

    await launch("worker", network=relay, skills=[skill], on_task=run)

    offer = OFFER.model_copy(
        update={"sender": sender, "skill": skill.name, "held_cents": held_cents}
    )

    outcome = asyncio.create_task(relay.deliver(offer))

    return CostPlusRun(await started, relay, done, outcome)


async def book_once(
    on_task: OnTask, skill: Skill = BOOKING, relay: Relay | None = None
) -> OutgoingTask:
    relay = MemoryRelay() if relay is None else relay
    await launch("agency", network=relay, skills=[skill], on_task=on_task)
    alice = await launch("alice", network=relay)

    return await alice.propose("agency", "Book my flight", skill=skill.name)


@pytest.fixture
def short_cost_interval(monkeypatch: pytest.MonkeyPatch) -> float:
    """Shortens how often a task reports its running cost, so tests can wait out the interval."""
    monkeypatch.setattr(incoming, "COST_REPORT_INTERVAL", 0.05)

    return 0.05


async def test_increment_cost_reports_the_sum_of_increments_with_task_complete() -> (
    None
):
    def run(task: IncomingTask, agent: Agent) -> str:
        task.increment_cost(200)
        task.increment_cost(300)

        return "done"

    outcome = await work(run)

    assert isinstance(outcome, CompleteEnvelope)
    assert outcome.cost_cents == 500


async def test_increment_cost_sums_increments_in_fractions_of_a_cent() -> None:
    def run(task: IncomingTask, agent: Agent) -> str:
        task.increment_cost(0.0137)
        task.increment_cost(0.0042)

        return "done"

    outcome = await work(run)

    assert isinstance(outcome, CompleteEnvelope)
    assert outcome.cost_cents == pytest.approx(0.0179)


async def test_memory_relay_completes_a_cost_plus_task_at_no_cost() -> None:
    network = MemoryRelay()
    research = replace(COST_PLUS, perform=lambda task, ctx: "done")
    await launch("worker", network=network, skills=[research])
    alice = await launch("alice", network=network)

    task = await alice.propose("worker", "Research", skill="research")

    assert list_texts(await task.result()) == ["done"]


async def test_increment_cost_sums_increments_made_while_artifacts_stream() -> None:
    def run(task: IncomingTask, agent: Agent) -> AsyncIterator[str]:
        task.increment_cost(1)

        return generate_tokens(task)

    outcome = await work(run)

    assert isinstance(outcome, CompleteEnvelope)
    assert outcome.cost_cents == 7


async def test_increment_cost_leaves_the_cost_off_tasks_that_never_increment_it() -> (
    None
):
    outcome = await work(lambda task, agent: "done")

    assert isinstance(outcome, CompleteEnvelope)
    assert outcome.cost_cents is None


async def test_increment_cost_completes_a_cost_plus_task_that_increments_its_cost() -> (
    None
):
    def run(task: IncomingTask, agent: Agent) -> str:
        task.increment_cost(0)

        return "done"

    outcome = await work(run, COST_PLUS)

    assert isinstance(outcome, CompleteEnvelope)
    assert outcome.cost_cents == 0


async def test_increment_cost_completes_a_cost_plus_task_that_never_calls_it_at_no_cost() -> (
    None
):
    outcome = await work(lambda task, agent: "done", COST_PLUS)

    assert isinstance(outcome, CompleteEnvelope)
    assert outcome.cost_cents is None


class CostMeter(Protocol):
    def increment_cost(self, cost_cents: float) -> None: ...


async def test_increment_cost_reports_what_a_helper_adds_from_performs_finally() -> (
    None
):
    def record_step(task: CostMeter, cost_cents: float) -> None:
        task.increment_cost(cost_cents)

    def perform(task: IncomingTask, ctx: SkillContext) -> str:
        try:
            record_step(task, 0.0137)

            return "done"
        finally:
            record_step(task, 0.0042)

    outcome = await work(lambda task, agent: None, replace(COST_PLUS, perform=perform))

    assert isinstance(outcome, CompleteEnvelope)
    assert outcome.cost_cents == pytest.approx(0.0179)


@pytest.mark.parametrize("cost", [-1, -0.5, math.nan, math.inf])
async def test_increment_cost_refuses_an_increment_that_isnt_a_finite_cost(
    cost: float,
) -> None:
    refusals: list[Exception] = []

    def run(task: IncomingTask, agent: Agent) -> str:
        task.increment_cost(100)

        try:
            task.increment_cost(cost)
        except AgentJamError as error:
            refusals.append(error)

        return "done"

    outcome = await work(run)

    assert len(refusals) == 1
    assert isinstance(outcome, CompleteEnvelope)
    assert outcome.cost_cents == 100


async def test_cost_reports_send_a_cost_plus_tasks_running_cost_at_most_once_an_interval(
    short_cost_interval: float,
) -> None:
    run = await start_cost_plus(COST_PLUS)

    run.task.increment_cost(1)
    run.task.increment_cost(2)
    await flush()

    assert CostDraft.model_construct(
        id=ANY, to="alice", task_id="p", cost_cents=3
    ) in list(run.relay.sent)

    run.task.increment_cost(4)
    await flush()

    assert list_cost_reports(run.relay.sent) == [3]

    await sleep(short_cost_interval * 2)

    assert list_cost_reports(run.relay.sent) == [3, 7]

    await run.finish()


async def test_cost_reports_report_right_away_once_the_charge_reaches_half_or_all_of_the_hold() -> (
    None
):
    run = await start_cost_plus(COST_PLUS, held_cents=12)

    for cost in [1, 4, 1, 4]:
        run.task.increment_cost(cost)
        await flush()

    assert list_cost_reports(run.relay.sent) == [1, 5, 10]

    await run.finish()


async def test_cost_reports_send_the_unreported_cost_before_completing_then_stop(
    short_cost_interval: float,
) -> None:
    run = await start_cost_plus(COST_PLUS)

    run.task.increment_cost(1)
    await flush()
    run.task.increment_cost(2)
    await run.finish()
    await sleep(short_cost_interval * 2)

    assert [
        (envelope.type, getattr(envelope, "cost_cents", None))
        for envelope in run.relay.sent[-2:]
    ] == [("task.cost", 3), ("task.complete", 3)]

    assert list_cost_reports(run.relay.sent) == [1, 3]


async def test_cost_reports_send_the_running_cost_of_a_task_the_agent_proposed_itself() -> (
    None
):
    run = await start_cost_plus(COST_PLUS, sender="worker")

    run.task.increment_cost(3)
    await flush()

    reports = [
        envelope for envelope in run.relay.sent if isinstance(envelope, CostDraft)
    ]

    assert [(report.to, report.cost_cents) for report in reports] == [("worker", 3)]

    await run.finish()


async def test_cost_reports_send_no_running_cost_for_a_skill_that_isnt_cost_plus() -> (
    None
):
    run = await start_cost_plus(
        Skill(name="research", description="Researches a topic")
    )

    run.task.increment_cost(5)
    await sleep(0.01)
    await run.finish()

    assert list_cost_reports(run.relay.sent) == []
    assert isinstance(outcome := run.relay.sent[-1], CompleteEnvelope)
    assert outcome.cost_cents == 5


async def test_cost_reports_expose_the_relays_hold_and_update_it_from_task_budget() -> (
    None
):
    run = await start_cost_plus(COST_PLUS, held_cents=50)

    assert run.task.held_cents == 50

    await run.relay.deliver(
        BudgetEnvelope(id="b", sender="alice", to="worker", task_id="p", held_cents=120)
    )

    assert run.task.held_cents == 120

    await run.finish()


async def test_cost_reports_leave_the_hold_unset_on_relays_that_dont_hold_funds() -> (
    None
):
    network = MemoryRelay()
    held: list[float | None] = []

    def run(task: IncomingTask, agent: Agent) -> str:
        held.append(task.held_cents)
        task.increment_cost(1)

        return "done"

    await launch("worker", network=network, skills=[COST_PLUS], on_task=run)
    alice = await launch("alice", network=network)
    task = await alice.propose("worker", "Go", skill="research")

    assert len(await task.result()) == 1
    assert held == [None]


async def test_commit_passes_the_relays_refusal_of_a_cancel_once_the_executor_commits_on_and_lets_the_task_finish() -> (
    None
):
    relay = ScriptedRelay()
    purchase: asyncio.Future[str] = asyncio.get_running_loop().create_future()
    executed: list[IncomingTask] = []

    async def book(incoming: IncomingTask, agent: Agent) -> str:
        executed.append(incoming)
        await incoming.commit()

        return await purchase

    task = await book_once(book, BOOKING, relay)
    events: list[TaskEvent] = []
    draining = asyncio.create_task(drain(task.events(), events))
    await wait_until(lambda: events == [CommitEvent()])
    relay.refuse_next(
        "task.cancel", TaskCommittedError(f'agency committed to task "{task.id}"')
    )

    with pytest.raises(TaskCommittedError):
        await task.cancel()

    purchase.set_result("Booked")
    await draining

    assert executed[0].cancellation is None
    assert await task.result() == [TextArtifact(id=ANY, text="Booked")]


async def test_commit_leaves_an_uncommitted_task_of_an_irreversible_skill_cancelable() -> (
    None
):
    task = await book_once(lambda incoming, agent: forever())

    await task.cancel()

    with pytest.raises(TaskCanceledError):
        await task.result()


async def test_commit_keeps_a_committed_task_running_when_its_requester_leaves() -> (
    None
):
    relay = MemoryRelay()
    committed: asyncio.Future[IncomingTask] = asyncio.get_running_loop().create_future()

    async def book(incoming: IncomingTask, agent: Agent) -> None:
        await incoming.commit()
        committed.set_result(incoming)
        await forever()

    await launch("agency", network=relay, skills=[BOOKING], on_task=book)
    alice = await launch("alice", network=relay)
    await alice.propose("agency", "Book my flight", skill="book")
    executed = await committed
    await flush()

    await alice.close()
    await flush()

    assert executed.cancellation is None


async def test_commit_refuses_to_commit_a_task_that_has_ended() -> None:
    executed: list[IncomingTask] = []

    def book(incoming: IncomingTask, agent: Agent) -> str:
        executed.append(incoming)

        return "Booked"

    task = await book_once(book)

    await task.result()

    with pytest.raises(
        AgentJamError, match=f'Task "{task.id}" has ended, so it can\'t be committed'
    ):
        await executed[0].commit()


async def test_commit_passes_the_relays_refusal_of_the_cancel_of_a_flat_priced_task_that_sent_part_of_its_result_on() -> (
    None
):
    relay = ScriptedRelay()
    finish: asyncio.Future[str] = asyncio.get_running_loop().create_future()

    async def summarize(incoming: IncomingTask, agent: Agent) -> str:
        await incoming.deliver("First half")

        return await finish

    task = await book_once(summarize, SUMMARY, relay)
    events: list[TaskEvent] = []
    draining = asyncio.create_task(drain(task.events(), events))
    await wait_until(lambda: len(events) == 1)
    relay.refuse_next(
        "task.cancel",
        TaskCommittedError(
            f'agency committed to task "{task.id}" or sent part of its result, so it can\'t be canceled'
        ),
    )

    with pytest.raises(TaskCommittedError) as refused:
        await task.cancel()

    assert (
        str(refused.value)
        == f'agency committed to task "{task.id}" or sent part of its result, so it can\'t be canceled'
    )

    finish.set_result("Second half")
    await draining

    assert len(await task.result()) == 2


async def test_commit_cancels_a_flat_priced_task_before_it_sent_any_of_its_result() -> (
    None
):
    task = await book_once(lambda incoming, agent: forever(), SUMMARY)

    await task.cancel()

    with pytest.raises(TaskCanceledError):
        await task.result()


async def test_commit_lets_the_requester_cancel_a_cost_plus_task_that_sent_part_of_its_result() -> (
    None
):
    async def research(incoming: IncomingTask, agent: Agent) -> None:
        incoming.increment_cost(1)
        await incoming.deliver("First half")
        await forever()

    task = await book_once(research, COST_PLUS)
    events: list[TaskEvent] = []
    draining = asyncio.create_task(drain(task.events(), events))
    await wait_until(lambda: len(events) == 1)

    await task.cancel()

    with pytest.raises(TaskCanceledError):
        await draining

    with pytest.raises(TaskCanceledError):
        await task.result()


async def test_commit_reports_the_whole_cost_with_the_commit_which_completion_repeats() -> (
    None
):
    relay = ManualRelay()

    async def book(task: IncomingTask, agent: Agent) -> str:
        task.increment_cost(100)
        await task.commit(cost_cents=400)

        return "Booked"

    await launch("worker", network=relay, skills=[PURCHASE], on_task=book)

    await relay.deliver(OFFER.model_copy(update={"skill": PURCHASE.name}))

    commits = [
        envelope for envelope in relay.sent if isinstance(envelope, CommitEnvelope)
    ]

    assert [commit.cost_cents for commit in commits] == [500]
    assert isinstance(outcome := relay.sent[-1], CompleteEnvelope)
    assert outcome.cost_cents == 500


async def test_commit_refuses_a_cost_plus_commit_when_the_task_has_no_cost_yet() -> (
    None
):
    refusals: list[Exception] = []

    async def book(task: IncomingTask, agent: Agent) -> str:
        try:
            await task.commit()
        except AgentJamError as error:
            refusals.append(error)

        task.increment_cost(0)

        return "done"

    outcome = await work(book, PURCHASE)

    assert [str(refusal) for refusal in refusals] == [
        'The "research" skill is priced cost-plus, so commit() must pass the cost_cents being committed to'
    ]

    assert isinstance(outcome, CompleteEnvelope)
    assert outcome.cost_cents == 0


async def test_commit_keeps_the_running_cost_unchanged_when_the_relay_refuses_it() -> (
    None
):
    relay = ScriptedRelay()
    reversible = Skill(
        name="research", description="Researches a topic", price=COST_PLUS.price
    )

    refusals: list[Exception] = []
    relay.refuse_next("task.commit", AgentJamError("Commit refused"))

    async def book(task: IncomingTask, agent: Agent) -> str:
        task.increment_cost(100)

        try:
            await task.commit(cost_cents=400)
        except AgentJamError as error:
            refusals.append(error)

        return "done"

    await launch("worker", network=relay, skills=[reversible], on_task=book)
    client = await join(relay, card("client"))

    await client.connection.send(
        ProposeEnvelope(id="p", to="worker", text="Go", skill=reversible.name)
    )

    await wait_until(
        lambda: bool(client.inbox) and client.inbox[-1].type == "task.complete"
    )

    assert len(refusals) == 1
    assert isinstance(outcome := client.inbox[-1], CompleteEnvelope)
    assert outcome.cost_cents == 100


async def test_commit_codes_the_failure_with_why_the_requester_couldnt_fund_it() -> (
    None
):
    def book(task: IncomingTask, agent: Agent) -> str:
        task.increment_cost(100)
        raise UncoveredCostError("Can't fund it", 600, "reload_failed")

    outcome = await work(book, PURCHASE)

    assert outcome == FailEnvelope.model_construct(
        id=ANY,
        to="alice",
        task_id="p",
        error="Can't fund it",
        uncovered="reload_failed",
    )


async def test_commit_leaves_the_cost_off_the_commit_of_a_task_that_isnt_cost_plus() -> (
    None
):
    relay = ManualRelay()

    async def book(task: IncomingTask, agent: Agent) -> str:
        await task.commit(cost_cents=400)

        return "Booked"

    await launch("worker", network=relay, skills=[BOOKING], on_task=book)

    await relay.deliver(OFFER.model_copy(update={"skill": BOOKING.name}))

    assert CommitEnvelope.model_construct(id=ANY, to="alice", task_id="p") in list(
        relay.sent
    )


async def start_on_bob(relay: ManualRelay) -> OutgoingTask:
    """Has "alice" propose a task to "bob", which `relay` accepts by hand."""
    alice = await launch("alice", network=relay)
    proposal = asyncio.create_task(alice.propose("bob", "Go"))
    await wait_until(lambda: len(relay.sent) == 1)
    await relay.deliver(
        AcceptEnvelope(id="a", sender="bob", to="alice", reply_to=relay.sent[0].id)
    )

    return await proposal


@pytest.mark.parametrize(
    ("code", "ended"),
    [
        ("action_expired", TaskFailedError),
        ("connection_revoked", TaskFailedError),
        ("parent_ended", TaskCanceledError),
        ("owner_canceled", TaskCanceledError),
    ],
)
async def test_relay_failures_end_the_requesters_task_with_the_error_its_code_calls_for(
    code: TaskEndCode, ended: type[Exception]
) -> None:
    relay = ManualRelay()
    task = await start_on_bob(relay)

    await relay.deliver(
        FailEnvelope(
            id="f",
            sender="bob",
            to="alice",
            task_id=task.id,
            error="The relay ended the task",
            code=code,
        )
    )

    with pytest.raises(ended, match=r"^The relay ended the task$"):
        await task.result()


@pytest.mark.parametrize(
    "code",
    ["max_price_reached", "cap_reached", "insufficient_credits", "reload_failed"],
)
async def test_relay_failures_cancel_the_requesters_task_once_its_funding_runs_out(
    code: TaskEndCode,
) -> None:
    relay = ManualRelay()
    task = await start_on_bob(relay)

    await relay.deliver(
        FailEnvelope(
            id="f",
            sender="bob",
            to="alice",
            task_id=task.id,
            error="The task's charge reached its limit",
            code=code,
        )
    )

    with pytest.raises(TaskCanceledError) as canceled:
        await task.result()

    assert (str(canceled.value), canceled.value.code) == (
        "The task's charge reached its limit",
        code,
    )


async def test_relay_failures_code_the_failure_with_why_the_requester_couldnt_fund_a_commit() -> (
    None
):
    relay = ManualRelay()
    task = await start_on_bob(relay)

    await relay.deliver(
        FailEnvelope(
            id="f",
            sender="bob",
            to="alice",
            task_id=task.id,
            error="Can't fund the purchase",
            uncovered="reload_failed",
        )
    )

    with pytest.raises(TaskFailedError) as failed:
        await task.result()

    assert (str(failed.value), failed.value.code) == (
        "Can't fund the purchase",
        "reload_failed",
    )
