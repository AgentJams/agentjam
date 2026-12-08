import asyncio
import dataclasses
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any, TypeAlias
from unittest.mock import ANY, Mock

import httpx
import pytest
from pydantic import BaseModel

from agentjam import (
    Agent,
    AgentJamError,
    Budget,
    Connection,
    ConnectOptions,
    DispatchedEvent,
    FiredEvent,
    IncomingTask,
    MemoryRelay,
    OutgoingTask,
    Period,
    Price,
    Proposal,
    Schedule,
    SecretStub,
    SessionEvents,
    SessionOptions,
    Skill,
    SkillCard,
    SkillContext,
    StopReason,
    Trigger,
    TriggerActivation,
    TriggerCard,
    TriggerChoice,
    TriggerContext,
    TriggerEvent,
    TriggerFailedError,
    TriggerSchedule,
    Verdict,
    accept,
    connect,
    reject,
)
from agentjam._protocol import (
    AcceptEnvelope,
    ProposeEnvelope,
    RejectEnvelope,
    ScheduleEndEnvelope,
    ScheduleStartEnvelope,
    TriggerFailedEnvelope,
    TriggerStoppedDraft,
    WatchedSchedule,
)
from agentjam._relay.base import Draft, Receiver, TriggerListing
from agentjam._types import FlatPrice
from agentjam._utils import spawn
from agentjam.grafana import grafana_connection
from tests.conftest import CLOCK_START
from tests.helpers import (
    ExtendedConnection,
    FakeClock,
    ManualRelay,
    drain,
    forever,
    launch,
    launched,
    list_texts,
    settle,
)
from tests.scripted_relay import ScriptedRelay
from tests.sources import ConnectedSource

DAY = 24 * 60 * 60.0

DAILY = Period(count=1, unit="day")

FLAT_PRICE = FlatPrice(amount_cents=50)

ListTriggers: TypeAlias = Callable[[list[WatchedSchedule]], Awaitable[TriggerListing]]

FROM_BOSS = TriggerChoice(name="new-email", config={"from": "boss@acme.com"})

MAIL_CONFIG = {
    "type": "object",
    "properties": {"from": {"type": "string"}},
    "required": ["from"],
}


def report(task: IncomingTask, agent: Agent) -> str:
    return f"Triaged {None if task.event is None else task.event.id}"


def list_sender_keys(schedule: TriggerSchedule) -> list[str]:
    return [f"mail:{schedule.config['from']}"]


class Mailbox:
    """A "new-email" trigger that records the schedules it watches, how to fire them, and which stopped.

    It subscribes each schedule to the keys `event_keys` assigns it, if given.
    """

    def __init__(
        self, event_keys: Callable[[TriggerSchedule], list[str]] | None = None
    ) -> None:
        self.started: list[TriggerSchedule] = []
        self.stopped: list[tuple[str, StopReason]] = []
        self._fires: dict[str, Callable[[TriggerEvent], Awaitable[None]]] = {}
        self._event_keys = event_keys
        self.trigger = Trigger(
            description="Fires for each new email from a sender",
            config=MAIL_CONFIG,
            on_schedule_active=self._activate,
        )

    def list_started(self) -> list[str]:
        return [schedule.id for schedule in self.started]

    async def fire(self, schedule_id: str, event: TriggerEvent) -> None:
        await self._fires[schedule_id](event)

    def _activate(
        self, schedule: TriggerSchedule, context: TriggerContext
    ) -> TriggerActivation:
        self.started.append(schedule)
        self._fires[schedule.id] = context.fire

        def stop(reason: StopReason) -> None:
            self.stopped.append((schedule.id, reason))

        keys = None if self._event_keys is None else self._event_keys(schedule)

        return TriggerActivation(event_keys=keys, stop=stop)


def construct_triage(trigger: Trigger, price: Price | None = None) -> Skill[Any, Any]:
    return Skill(
        name="triage",
        description="Triages email",
        triggers={"new-email": trigger},
        price=price,
    )


@dataclass
class Triaging:
    relay: ScriptedRelay
    box: Mailbox
    options: ConnectOptions
    executor: Agent
    requester: Agent

    async def reconnect(self) -> Agent:
        """Connects another session of the "inbox" executor."""
        session = await connect("inbox", network=self.relay, **self.options)
        launched.append(session)

        return session

    async def schedule_triage(self, **options: Any) -> Schedule:
        return await self.requester.schedule(
            "inbox", "Triage", skill="triage", trigger=FROM_BOSS, **options
        )


async def connect_inbox(
    inbox: ConnectOptions | None = None, box: Mailbox | None = None
) -> Triaging:
    """Connects an "inbox" executor with the mailbox trigger, and an "alice" to schedule it."""
    relay = ScriptedRelay()
    box = Mailbox() if box is None else box
    options: ConnectOptions = {
        "skills": [construct_triage(box.trigger)],
        "on_task": report,
        **(inbox or {}),
    }
    executor = await launch("inbox", network=relay, **options)
    requester = await launch("alice", network=relay)

    return Triaging(relay, box, options, executor, requester)


def construct_listed(id: str) -> TriggerSchedule:
    return TriggerSchedule(
        id=id,
        sender="alice",
        principal="guest:alice",
        text="Triage",
        skill="triage",
        trigger="new-email",
        config={"from": "boss@acme.com"},
    )


def follow(schedule: Schedule) -> list[OutgoingTask]:
    """Reads a schedule's runs in the background."""
    runs: list[OutgoingTask] = []
    spawn(drain(schedule.runs(), runs))

    return runs


class Executed:
    """An `on_task` that reports each task, keeping the tasks it ran."""

    def __init__(self) -> None:
        self.tasks: list[IncomingTask] = []

    def __call__(self, task: IncomingTask, agent: Agent) -> str:
        self.tasks.append(task)

        return report(task, agent)


def construct_watched(schedule_id: str) -> WatchedSchedule:
    return WatchedSchedule(requester="alice", schedule_id=schedule_id)


def list_triggers_of(schedules: list[TriggerSchedule]) -> ListTriggers:
    async def list_triggers(watching: list[WatchedSchedule]) -> TriggerListing:
        return TriggerListing(schedules=schedules, ended=[])

    return list_triggers


async def test_start_the_trigger_once_accepted_with_the_requesters_config(
    clock: FakeClock,
) -> None:
    triaging = await connect_inbox()

    expires_at = CLOCK_START + timedelta(days=7)
    schedule = await triaging.requester.schedule(
        "inbox",
        "Triage my email",
        skill="triage",
        trigger=FROM_BOSS,
        expires_at=expires_at,
    )
    await settle()

    assert triaging.box.started == [
        TriggerSchedule(
            id=schedule.id,
            sender="alice",
            principal="guest:alice",
            text="Triage my email",
            skill="triage",
            trigger="new-email",
            config={"from": "boss@acme.com"},
            expires_at=expires_at,
        )
    ]


async def test_start_the_trigger_with_the_requesters_input() -> None:
    class Label(BaseModel):
        label: str

    box = Mailbox()
    labeled = dataclasses.replace(construct_triage(box.trigger), input=Label)
    triaging = await connect_inbox({"skills": [labeled]}, box)

    await triaging.schedule_triage(input={"label": "urgent"})
    await settle()

    assert [schedule.input for schedule in box.started] == [{"label": "urgent"}]


async def test_run_once_per_fired_event_which_both_agents_see() -> None:
    executed = Executed()
    triaging = await connect_inbox({"on_task": executed})

    schedule = await triaging.schedule_triage()
    runs = follow(schedule)
    await settle()

    first = TriggerEvent(id="m1", summary="Email from boss about Q3")
    second = TriggerEvent(id="m2", summary="Email from boss")
    await triaging.box.fire(schedule.id, first)
    await triaging.box.fire(schedule.id, first)
    await triaging.box.fire(schedule.id, second)
    await settle()

    assert [(run.id, run.event) for run in runs] == [
        (f"{schedule.id}:1", first),
        (f"{schedule.id}:2", second),
    ]
    assert list_texts(await runs[0].result()) == ["Triaged m1"]
    assert [task.event for task in executed.tasks] == [
        FiredEvent(id="m1", summary=first.summary, name="new-email", data={}),
        FiredEvent(id="m2", summary=second.summary, name="new-email", data={}),
    ]


async def test_hand_an_events_data_to_the_executor_alone() -> None:
    executed = Executed()
    triaging = await connect_inbox({"on_task": executed})

    schedule = await triaging.schedule_triage()
    runs = follow(schedule)
    await settle()

    data = {"messageId": "m1", "$from": "boss@example.com"}
    await triaging.box.fire(
        schedule.id, TriggerEvent(id="m1", summary="Email", data=data)
    )
    await settle()

    assert [task.event for task in executed.tasks] == [
        FiredEvent(id="m1", summary="Email", name="new-email", data=data)
    ]
    assert [run.event for run in runs] == [TriggerEvent(id="m1", summary="Email")]


async def test_let_runs_overlap_unlike_cron_schedules() -> None:
    blocked: asyncio.Future[str] = asyncio.get_running_loop().create_future()
    started: list[str] = []

    async def run(task: IncomingTask, agent: Agent) -> str:
        started.append(task.id)
        if task.event is not None and task.event.id == "m1":
            return await blocked

        return report(task, agent)

    triaging = await connect_inbox({"on_task": run})

    schedule = await triaging.schedule_triage()
    await settle()
    await triaging.box.fire(schedule.id, TriggerEvent(id="m1", summary="First"))
    await triaging.box.fire(schedule.id, TriggerEvent(id="m2", summary="Second"))
    await settle()
    blocked.set_result("Late")

    assert started == [f"{schedule.id}:1", f"{schedule.id}:2"]


async def test_stop_the_trigger_once_the_requester_ends_the_schedule() -> None:
    executed = Executed()
    triaging = await connect_inbox({"on_task": executed})

    schedule = await triaging.schedule_triage()
    await settle()
    await schedule.end("Inbox zero")
    await settle()
    await triaging.box.fire(schedule.id, TriggerEvent(id="m1", summary="Too late"))
    await settle()

    assert triaging.box.stopped == [(schedule.id, "ended")]
    assert executed.tasks == []


async def test_stop_the_trigger_once_the_executor_ends_the_schedule_telling_the_relay() -> (
    None
):
    triaging = await connect_inbox()

    schedule = await triaging.schedule_triage()
    await settle()
    await triaging.executor.end_schedule("alice", schedule.id, reason="Mailbox closed")
    await settle()

    assert triaging.box.stopped == [(schedule.id, "ended")]
    assert [
        (draft.sender, draft.to, draft.schedule_id)
        for draft in triaging.relay.sent
        if isinstance(draft, TriggerStoppedDraft)
    ] == [("inbox", "alice", schedule.id)]
    assert await schedule.ended() == "Mailbox closed"


async def test_stop_the_trigger_once_the_schedule_expires(clock: FakeClock) -> None:
    triaging = await connect_inbox()

    schedule = await triaging.schedule_triage(
        expires_at=CLOCK_START + timedelta(days=1)
    )
    await clock.advance(2 * DAY)

    assert await schedule.ended() == "The schedule reached its expiry"
    assert triaging.box.stopped == [(schedule.id, "ended")]


async def test_stop_when_the_executor_closes_which_ends_the_schedule_for_good() -> None:
    triaging = await connect_inbox()

    schedule = await triaging.schedule_triage()
    await settle()
    await triaging.executor.close()
    await triaging.reconnect()
    await settle()

    assert triaging.box.stopped == [(schedule.id, "closing")]
    assert len(triaging.box.started) == 1
    assert await schedule.ended() == "inbox disconnected"


async def test_are_restarted_only_while_active() -> None:
    triaging = await connect_inbox()

    schedule = await triaging.schedule_triage()
    await settle()
    await triaging.executor.close()
    await settle()
    await schedule.end("Done")
    await triaging.reconnect()
    await settle()

    assert len(triaging.box.started) == 1


async def test_pass_the_trigger_and_budget_to_on_proposal() -> None:
    proposals: list[Proposal] = []

    def refuse(proposal: Proposal, context: SkillContext) -> Verdict:
        proposals.append(proposal)

        return reject("Not today")

    box = Mailbox()
    triaging = await connect_inbox(
        {"skills": [construct_triage(box.trigger, FLAT_PRICE)], "on_proposal": refuse},
        box,
    )

    budget = Budget(period=DAILY, max_runs=20, max_amount_cents=500)
    with pytest.raises(AgentJamError) as rejected:
        await triaging.schedule_triage(budget=budget)

    assert getattr(rejected.value, "reason", None) == "Not today"
    assert proposals == [
        Proposal(
            sender="alice",
            principal="guest:alice",
            text="Triage",
            skill="triage",
            trigger=FROM_BOSS,
            budget=budget,
            attachments=[],
        )
    ]


async def test_refuse_a_trigger_the_skill_doesnt_declare() -> None:
    triaging = await connect_inbox()

    with pytest.raises(
        AgentJamError, match='inbox has no trigger named "new-sms" for this skill'
    ):
        await triaging.requester.schedule(
            "inbox",
            "Triage",
            skill="triage",
            trigger=TriggerChoice(name="new-sms", config={}),
        )


async def test_refuse_a_trigger_the_skill_doesnt_declare_before_on_proposal_sees_it() -> (
    None
):
    on_proposal = Mock(return_value=accept())
    triaging = await connect_inbox({"on_proposal": on_proposal})

    with pytest.raises(
        AgentJamError, match='inbox has no trigger named "new-sms" for this skill'
    ):
        await triaging.requester.schedule(
            "inbox",
            "Triage",
            skill="triage",
            trigger=TriggerChoice(name="new-sms", config={}),
        )

    on_proposal.assert_not_called()


async def test_take_an_optional_budget_on_a_priced_skill() -> None:
    box = Mailbox()
    triaging = await connect_inbox(
        {"skills": [construct_triage(box.trigger, FLAT_PRICE)]}, box
    )

    unbudgeted = await triaging.schedule_triage()
    budgeted = await triaging.schedule_triage(
        budget=Budget(period=DAILY, max_amount_cents=500)
    )

    assert (unbudgeted.to, budgeted.to) == ("inbox", "inbox")


async def test_report_a_trigger_that_fails_to_activate() -> None:
    errors: list[Exception] = []
    failure = RuntimeError("Mail API is down")

    def fail(schedule: TriggerSchedule, context: TriggerContext) -> None:
        raise failure

    box = Mailbox()
    failing = dataclasses.replace(box.trigger, on_schedule_active=fail)
    triaging = await connect_inbox(
        {"skills": [construct_triage(failing)], "on_error": errors.append}
    )

    await triaging.schedule_triage()
    await settle()

    assert errors == [failure]


async def test_give_the_hook_the_schedules_connected_accounts() -> None:
    refused: asyncio.Future[Exception] = asyncio.get_running_loop().create_future()

    async def read_mail(schedule: TriggerSchedule, context: TriggerContext) -> None:
        try:
            await context.credentials(ConnectedSource("gmail", ["gmail.readonly"]))
        except Exception as error:
            refused.set_result(error)

    reading = dataclasses.replace(Mailbox().trigger, on_schedule_active=read_mail)
    triaging = await connect_inbox({"skills": [construct_triage(reading)]})

    await triaging.schedule_triage()
    await settle()

    assert str(await refused) == 'The "triage" skill declares no gmail connection'


def construct_dispatched(
    id: str, event_keys: list[str] | None = None
) -> DispatchedEvent:
    return DispatchedEvent(
        event_keys=["mail:boss@acme.com"] if event_keys is None else event_keys,
        id=id,
        summary=f"Email {id}",
        data={"messageId": id},
    )


async def test_event_keys_start_a_run_of_the_subscribed_schedule_once_per_event() -> (
    None
):
    executed = Executed()
    triaging = await connect_inbox({"on_task": executed}, Mailbox(list_sender_keys))
    executor = triaging.executor

    schedule = await triaging.schedule_triage()
    runs = follow(schedule)
    await settle()

    await executor.dispatch(construct_dispatched("m1"))
    await executor.dispatch(construct_dispatched("m1"))
    await executor.dispatch(construct_dispatched("m2", ["mail:carol@acme.com"]))
    await settle()

    assert [run.event for run in runs] == [TriggerEvent(id="m1", summary="Email m1")]
    assert [task.event for task in executed.tasks] == [
        FiredEvent(
            id="m1", summary="Email m1", name="new-email", data={"messageId": "m1"}
        )
    ]


async def test_event_keys_start_a_run_of_every_schedule_subscribed_to_one_of_them() -> (
    None
):
    triaging = await connect_inbox(box=Mailbox(list_sender_keys))

    boss = await triaging.schedule_triage()
    carol = await triaging.requester.schedule(
        "inbox",
        "Triage",
        skill="triage",
        trigger=TriggerChoice(name="new-email", config={"from": "carol@acme.com"}),
    )
    boss_runs, carol_runs = follow(boss), follow(carol)
    await settle()

    await triaging.executor.dispatch(
        construct_dispatched("m1", ["mail:boss@acme.com", "mail:carol@acme.com"])
    )
    await settle()

    assert [run.id for run in boss_runs] == [f"{boss.id}:1"]
    assert [run.id for run in carol_runs] == [f"{carol.id}:1"]


async def test_event_keys_run_events_another_session_of_the_executor_dispatches() -> (
    None
):
    box = Mailbox(list_sender_keys)
    triaging = await connect_inbox(box=box)

    schedule = await triaging.schedule_triage()
    runs = follow(schedule)
    await settle()
    webhook = await triaging.reconnect()
    await webhook.dispatch(construct_dispatched("m1"))
    await settle()

    assert len(box.started) == 1
    assert list_texts(await runs[0].result()) == ["Triaged m1"]


async def test_event_keys_dont_run_once_the_schedule_ends() -> None:
    executed = Executed()
    triaging = await connect_inbox({"on_task": executed}, Mailbox(list_sender_keys))

    schedule = await triaging.schedule_triage()
    await settle()
    await schedule.end("Inbox zero")
    await settle()
    await triaging.executor.dispatch(construct_dispatched("m1"))
    await settle()

    assert executed.tasks == []


async def test_event_keys_are_sent_as_each_hook_returns_them_again_on_each_connect() -> (
    None
):
    box = Mailbox(list_sender_keys)
    relay = ManualRelay(list_triggers_of([construct_listed("s1")]))
    skills = [construct_triage(box.trigger)]

    first = await launch("inbox", network=relay, skills=skills)
    await settle()
    await first.close()
    launched.append(await connect("inbox", network=relay, skills=skills))
    await settle()

    subscribe = {
        "type": "trigger.subscribe",
        "id": ANY,
        "to": "alice",
        "scheduleId": "s1",
        "eventKeys": ["mail:boss@acme.com"],
    }
    assert [draft.to_wire() for draft in relay.sent] == [subscribe, subscribe]
    assert box.stopped == [("s1", "closing")]


async def test_event_keys_are_all_a_hook_needs_to_return_ending_without_a_stop() -> (
    None
):
    errors: list[Exception] = []

    def subscribe(
        schedule: TriggerSchedule, context: TriggerContext
    ) -> TriggerActivation:
        return TriggerActivation(event_keys=list_sender_keys(schedule))

    keys_only = dataclasses.replace(Mailbox().trigger, on_schedule_active=subscribe)
    triaging = await connect_inbox(
        {"skills": [construct_triage(keys_only)], "on_error": errors.append}
    )

    schedule = await triaging.schedule_triage()
    runs = follow(schedule)
    await settle()
    await triaging.executor.dispatch(construct_dispatched("m1"))
    await settle()
    await schedule.end("Inbox zero")
    await settle()

    assert list_texts(await runs[0].result()) == ["Triaged m1"]
    assert errors == []


async def test_event_keys_arent_sent_for_a_hook_that_returns_nothing() -> None:
    def ignore(schedule: TriggerSchedule, context: TriggerContext) -> None:
        return None

    silent = dataclasses.replace(Mailbox().trigger, on_schedule_active=ignore)
    relay = ManualRelay(list_triggers_of([construct_listed("s1")]))

    await launch("inbox", network=relay, skills=[construct_triage(silent)])
    await settle()

    assert relay.sent == []


async def test_event_keys_arent_sent_once_the_schedule_stopped_before_its_hook_returned() -> (
    None
):
    activated = asyncio.Event()

    async def subscribe_late(
        schedule: TriggerSchedule, context: TriggerContext
    ) -> TriggerActivation:
        await activated.wait()

        return TriggerActivation(event_keys=["mail:boss@acme.com"])

    slow = dataclasses.replace(Mailbox().trigger, on_schedule_active=subscribe_late)
    relay = ManualRelay(list_triggers_of([construct_listed("s1")]))
    await launch("inbox", network=relay, skills=[construct_triage(slow)])

    ending = asyncio.create_task(
        relay.deliver(
            ScheduleEndEnvelope(id="end", sender="alice", to="inbox", schedule_id="s1")
        )
    )
    activated.set()
    await ending
    await settle()

    assert [draft.type for draft in relay.sent] == ["collect", "trigger.stopped"]


class RefusingRelay(ManualRelay):
    """A manual relay whose connections refuse everything they send with `refusal`."""

    def __init__(self, triggers: ListTriggers, refusal: Exception) -> None:
        super().__init__(triggers)
        self._refusal = refusal

    async def connect(
        self,
        name: str,
        receive: Receiver,
        events: SessionEvents | None = None,
        options: SessionOptions | None = None,
    ) -> Connection:
        connection = await super().connect(name, receive, events, options)

        async def send(envelope: Draft) -> None:
            raise self._refusal

        refusing: Connection = ExtendedConnection(connection, {"send": send})

        return refusing


async def test_event_keys_report_a_subscription_the_relay_refuses() -> None:
    errors: list[Exception] = []
    box = Mailbox(list_sender_keys)
    refusal = RuntimeError("Schedule isn't active")
    relay = RefusingRelay(list_triggers_of([construct_listed("s1")]), refusal)

    await launch(
        "inbox",
        network=relay,
        skills=[construct_triage(box.trigger)],
        on_error=errors.append,
    )
    await settle()

    assert errors == [refusal]


async def test_listed_trigger_schedules_start_before_connect_returns() -> None:
    box = Mailbox()
    relay = ManualRelay(
        list_triggers_of([construct_listed("s1"), construct_listed("s2")])
    )

    await launch("inbox", network=relay, skills=[construct_triage(box.trigger)])

    assert box.list_started() == ["s1", "s2"]


async def test_listed_trigger_schedules_are_reconciled_once_the_session_is_replaced() -> (
    None
):
    box = Mailbox()
    schedules = [construct_listed("s1"), construct_listed("s2")]

    async def list_triggers(watching: list[WatchedSchedule]) -> TriggerListing:
        return TriggerListing(schedules=schedules, ended=[])

    relay = ManualRelay(list_triggers)
    await launch(
        "inbox",
        network=relay,
        skills=[construct_triage(box.trigger)],
        on_error=lambda error: None,
    )

    schedules = [construct_listed("s2"), construct_listed("s3")]
    relay.replace_session()
    await settle()

    assert box.list_started() == ["s1", "s2", "s3"]
    assert box.stopped == [("s1", "handover")]


async def test_listed_trigger_schedules_arent_started_once_they_end_while_listed() -> (
    None
):
    box = Mailbox()
    listing: asyncio.Future[TriggerListing] = asyncio.get_running_loop().create_future()
    calls = 0

    async def list_triggers(watching: list[WatchedSchedule]) -> TriggerListing:
        nonlocal calls
        calls += 1

        return TriggerListing(schedules=[], ended=[]) if calls == 1 else await listing

    relay = ManualRelay(list_triggers)
    await launch(
        "inbox",
        network=relay,
        skills=[construct_triage(box.trigger)],
        on_error=lambda error: None,
    )

    relay.replace_session()
    await relay.deliver(
        ScheduleEndEnvelope(id="end", sender="alice", to="inbox", schedule_id="s1")
    )
    listing.set_result(TriggerListing(schedules=[construct_listed("s1")], ended=[]))
    await settle()

    assert box.started == []


async def test_listed_trigger_schedules_stop_with_ended_once_reported_ended_telling_the_relay() -> (
    None
):
    box = Mailbox()
    listings = [
        TriggerListing(
            schedules=[construct_listed("s1"), construct_listed("s2")], ended=[]
        ),
        TriggerListing(
            schedules=[construct_listed("s2")], ended=[construct_watched("s1")]
        ),
    ]
    watched: list[list[WatchedSchedule]] = []

    async def list_triggers(watching: list[WatchedSchedule]) -> TriggerListing:
        watched.append(watching)

        return listings[len(watched) - 1]

    relay = ManualRelay(list_triggers)
    await launch(
        "inbox",
        network=relay,
        skills=[construct_triage(box.trigger)],
        on_error=lambda error: None,
    )

    relay.replace_session()
    await settle()

    assert watched == [[], [construct_watched("s1"), construct_watched("s2")]]
    assert box.stopped == [("s1", "ended")]
    [stopped] = relay.sent
    assert isinstance(stopped, TriggerStoppedDraft)
    assert (stopped.to, stopped.schedule_id) == ("alice", "s1")


async def test_listed_trigger_schedules_stop_once_when_their_schedule_end_arrives_while_reported_ended() -> (
    None
):
    box = Mailbox()
    listing: asyncio.Future[TriggerListing] = asyncio.get_running_loop().create_future()
    calls = 0

    async def list_triggers(watching: list[WatchedSchedule]) -> TriggerListing:
        nonlocal calls
        calls += 1
        if calls == 1:
            return TriggerListing(schedules=[construct_listed("s1")], ended=[])

        return await listing

    relay = ManualRelay(list_triggers)
    await launch(
        "inbox",
        network=relay,
        skills=[construct_triage(box.trigger)],
        on_error=lambda error: None,
    )

    relay.replace_session()
    await relay.deliver(
        ScheduleEndEnvelope(id="end", sender="alice", to="inbox", schedule_id="s1")
    )
    listing.set_result(TriggerListing(schedules=[], ended=[construct_watched("s1")]))
    await settle()

    assert box.stopped == [("s1", "ended")]
    assert [draft.type for draft in relay.sent] == ["collect", "trigger.stopped"]


async def test_listed_trigger_schedules_arent_requested_by_agents_without_triggers() -> (
    None
):
    calls = 0

    async def list_triggers(watching: list[WatchedSchedule]) -> TriggerListing:
        nonlocal calls
        calls += 1

        return TriggerListing(schedules=[], ended=[])

    relay = ManualRelay(list_triggers)

    await launch("inbox", network=relay, on_task=report)

    assert calls == 0


async def test_started_trigger_schedules_start_once_the_relay_says_theyre_active() -> (
    None
):
    box = Mailbox()
    relay = ManualRelay()
    await launch(
        "inbox", network=relay, skills=[construct_triage(box.trigger)], on_task=report
    )

    await relay.deliver(
        ProposeEnvelope(
            id="s1",
            sender="alice",
            to="inbox",
            text="Triage",
            skill="triage",
            trigger=FROM_BOSS,
        )
    )
    await settle()

    [verdict] = relay.sent
    assert isinstance(verdict, AcceptEnvelope)
    assert verdict.reply_to == "s1"
    assert box.started == []

    await relay.deliver(
        ScheduleStartEnvelope(
            id="s1:start",
            sender="alice",
            to="inbox",
            schedule_id="s1",
            text="Triage",
            skill="triage",
            trigger="new-email",
            config=FROM_BOSS.config,
            expires_at="2030-01-01T00:00:00.000Z",
        )
    )
    await settle()

    assert box.started == [
        construct_listed("s1").model_copy(
            update={"expires_at": datetime(2030, 1, 1, tzinfo=UTC)}
        )
    ]


GRAFANA = grafana_connection()

TriggerStop = Callable[[StopReason, TriggerContext], Awaitable[None]]


@dataclass
class Watching:
    requests: list[str]
    schedule: Schedule
    contexts: list[TriggerContext]

    async def fetch_watches(self) -> httpx.Response:
        return await self.contexts[0].connection_fetch(GRAFANA)("/api/watches")


async def watch_grafana(stop: TriggerStop, inbox: ConnectOptions) -> Watching:
    """Schedules an "inbox" whose trigger reaches a Grafana account, recording its requests, and stops through `stop`."""
    requests: list[str] = []
    contexts: list[TriggerContext] = []

    def answer(request: httpx.Request) -> httpx.Response:
        requests.append(f"{request.method} {request.url}")

        return httpx.Response(200, text="ok")

    relay = MemoryRelay(secrets={"grafana": SecretStub(fetch=answer)})

    def watch(schedule: TriggerSchedule, context: TriggerContext) -> TriggerActivation:
        contexts.append(context)

        return TriggerActivation(stop=lambda reason: stop(reason, context))

    watching = dataclasses.replace(Mailbox().trigger, on_schedule_active=watch)
    triage = dataclasses.replace(construct_triage(watching), connections=[GRAFANA])
    options: ConnectOptions = {"skills": [triage], "on_task": report, **inbox}
    await launch("inbox", network=relay, **options)

    requester = await launch("alice", network=relay)
    schedule = await requester.schedule(
        "inbox", "Triage", skill="triage", trigger=FROM_BOSS
    )
    await settle()

    return Watching(requests, schedule, contexts)


async def test_trigger_stops_reach_an_ended_schedules_connections_until_they_resolve() -> (
    None
):
    reasons: list[StopReason] = []
    errors: list[Exception] = []

    async def delete_watch(reason: StopReason, context: TriggerContext) -> None:
        reasons.append(reason)
        await context.connection_fetch(GRAFANA)("/api/watches/1", method="DELETE")

    watching = await watch_grafana(delete_watch, {"on_error": errors.append})

    await watching.schedule.end("Inbox zero")
    await settle()

    assert reasons == ["ended"]
    assert watching.requests == ["DELETE https://grafana.test/api/watches/1"]
    assert errors == []


async def test_trigger_stops_report_a_stop_that_runs_past_30_seconds_which_still_reaches_the_schedules_connections(
    clock: FakeClock,
) -> None:
    errors: list[Exception] = []

    async def hang(reason: StopReason, context: TriggerContext) -> None:
        await forever()

    watching = await watch_grafana(hang, {"on_error": errors.append})

    await watching.schedule.end("Inbox zero")
    await clock.advance(29)
    late = await watching.fetch_watches()
    await clock.advance(1)

    assert late.status_code == 200
    assert [str(error) for error in errors] == [
        f"The trigger of schedule alice/{watching.schedule.id} didn't stop within 30 seconds"
    ]


async def test_trigger_stops_get_handover_once_another_session_takes_the_schedule() -> (
    None
):
    box = Mailbox()
    triaging = await connect_inbox(box=box)
    schedule = await triaging.schedule_triage()
    await settle()
    await triaging.reconnect()

    await triaging.executor.drain(deadline=0)
    triaging.relay.hand_over_watch("alice", schedule.id, from_=0, to=1)
    await settle()

    assert box.stopped == [(schedule.id, "handover")]
    assert box.list_started() == [schedule.id, schedule.id]


async def test_trigger_stops_get_closing_once_an_unrelieved_draining_session_closes() -> (
    None
):
    box = Mailbox()
    triaging = await connect_inbox(box=box)
    schedule = await triaging.schedule_triage()
    await settle()

    await triaging.executor.drain(deadline=0)
    await settle()
    drained = list(box.stopped)
    await triaging.executor.close()

    assert drained == []
    assert box.stopped == [(schedule.id, "closing")]


async def test_failed_trigger_fires_are_reported_to_on_error_with_the_event() -> None:
    relay = ManualRelay()
    errors: list[Exception] = []
    await launch("inbox", network=relay, on_task=report, on_error=errors.append)

    await relay.deliver(
        TriggerFailedEnvelope(
            id="s1:msg_1:failed",
            sender="alice",
            to="inbox",
            schedule_id="s1",
            event_id="msg_1",
            error="Billing stayed unavailable",
        )
    )

    failure = errors[-1]
    assert isinstance(failure, TriggerFailedError)
    assert (failure.requester, failure.schedule_id, failure.event_id, str(failure)) == (
        "alice",
        "s1",
        "msg_1",
        "Event msg_1 of alice's schedule s1 didn't start a run: Billing stayed unavailable",
    )


async def test_trigger_declarations_are_advertised_on_the_card_without_their_start() -> (
    None
):
    triaging = await connect_inbox()

    [found] = await triaging.requester.find(skill="triage")

    trigger = triaging.box.trigger
    assert found.skills == [
        SkillCard(
            name="triage",
            description="Triages email",
            triggers=[
                TriggerCard(
                    name="new-email",
                    description=trigger.description,
                    config=trigger.config,
                )
            ],
        )
    ]


async def test_trigger_declarations_are_checked_by_the_default_on_proposal() -> None:
    relay = ManualRelay()
    await launch(
        "inbox",
        network=relay,
        skills=[Skill(name="triage", description="Triages email")],
        on_task=report,
    )

    await relay.deliver(
        ProposeEnvelope(
            id="p1",
            sender="alice",
            to="inbox",
            text="Triage",
            skill="triage",
            trigger=FROM_BOSS,
        )
    )

    [verdict] = relay.sent
    assert isinstance(verdict, RejectEnvelope)
    assert (verdict.reply_to, verdict.reason) == (
        "p1",
        'inbox has no trigger named "new-email" for this skill',
    )
