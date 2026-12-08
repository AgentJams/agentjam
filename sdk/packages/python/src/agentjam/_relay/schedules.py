import asyncio
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Literal, TypeAlias, assert_never

from agentjam import _cron
from agentjam._errors import AgentJamError
from agentjam._protocol import (
    AcceptEnvelope,
    AttachmentRef,
    DeliveredEnvelope,
    DispatchDraft,
    ErrorEnvelope,
    ProposeEnvelope,
    RecurEnvelope,
    RecurEvent,
    RejectEnvelope,
    RequireEnvelope,
    ScheduleEndCode,
    ScheduleEndEnvelope,
    ScheduleStartEnvelope,
    TriggerFireDraft,
    TriggerSubscribeDraft,
)
from agentjam._relay.sessions import request_key
from agentjam._types import Cron, JsonObject, TriggerChoice, TriggerEvent
from agentjam._utils import create_id

Deliver: TypeAlias = Callable[[str, DeliveredEnvelope], None]
"""Delivers an envelope to an agent of the relay, dropping it if the agent isn't connected."""

EXPIRY_REASON = "The schedule reached its expiry"


@dataclass(eq=False)
class ScheduleRecord:
    id: str
    requester: str
    executor: str
    principal: str | None
    text: str
    skill: str | None
    input: JsonObject | None
    attachments: list[AttachmentRef] | None
    cron: Cron | None
    trigger: TriggerChoice | None
    expires_at: datetime | None
    status: Literal["proposed", "active", "ended"] = "proposed"
    runs: int = 0
    next_run_at: datetime | None = None
    """When the next run of a cron schedule is due, unless its cron never matches again."""
    event_keys: set[str] = field(default_factory=set)
    """The keys of the dispatched events that start runs, which the executor's trigger subscribed the schedule to."""
    events: set[str] = field(default_factory=set)
    """The ids of the trigger events that started runs."""
    timer: asyncio.TimerHandle | None = None


def get_now() -> datetime:
    return datetime.now(UTC)


def parse_expiry(proposal: ProposeEnvelope) -> datetime | None:
    if not proposal.expires_at:
        return None

    return datetime.fromisoformat(proposal.expires_at).astimezone(UTC)


def construct_recur(
    schedule: ScheduleRecord, event: TriggerEvent | None
) -> RecurEnvelope:
    return RecurEnvelope(
        id=create_id(),
        sender=schedule.requester,
        to=schedule.executor,
        schedule_id=schedule.id,
        task_id=f"{schedule.id}:{schedule.runs}",
        run=schedule.runs,
        principal=schedule.principal,
        text=schedule.text,
        skill=schedule.skill,
        input=schedule.input,
        attachments=schedule.attachments,
        event_id=None if event is None else event.id,
        summary=None if event is None else event.summary,
        event=(
            None
            if event is None or schedule.trigger is None
            else RecurEvent(trigger=schedule.trigger.name)
        ),
    )


def construct_start(
    schedule: ScheduleRecord, trigger: TriggerChoice, skill: str
) -> ScheduleStartEnvelope:
    expires_at = schedule.expires_at

    return ScheduleStartEnvelope(
        id=create_id(),
        sender=schedule.requester,
        to=schedule.executor,
        schedule_id=schedule.id,
        principal=schedule.principal,
        text=schedule.text,
        skill=skill,
        trigger=trigger.name,
        config=trigger.config,
        input=schedule.input,
        attachments=schedule.attachments,
        expires_at=None if expires_at is None else expires_at.isoformat(),
    )


def construct_ending(
    schedule: ScheduleRecord,
    sender: str,
    to: str,
    *,
    code: ScheduleEndCode,
    reason: str,
) -> ScheduleEndEnvelope:
    return ScheduleEndEnvelope(
        id=create_id(),
        sender=sender,
        to=to,
        schedule_id=schedule.id,
        reason=reason,
        code=code,
    )


class ScheduleBook:
    """Runs the schedules agents propose through a `MemoryRelay`, ending each once either party leaves."""

    def __init__(self, deliver: Deliver) -> None:
        self._deliver = deliver
        self._schedules: dict[str, ScheduleRecord] = {}

    def propose(self, proposal: ProposeEnvelope) -> None:
        """Records a proposal with a cron or trigger as a schedule."""
        key = request_key(proposal.sender, proposal.id)
        is_scheduled = proposal.cron is not None or proposal.trigger is not None
        if not is_scheduled or key in self._schedules:
            return

        self._schedules[key] = ScheduleRecord(
            id=proposal.id,
            requester=proposal.sender,
            executor=proposal.to,
            principal=proposal.principal,
            text=proposal.text,
            skill=proposal.skill,
            input=proposal.input,
            attachments=proposal.attachments,
            cron=proposal.cron,
            trigger=proposal.trigger,
            expires_at=parse_expiry(proposal),
        )

    def start(self, schedule: ScheduleRecord) -> None:
        """Starts a trigger schedule that needs no proposal, such as a subscription, telling its executor to watch it."""
        self._schedules[request_key(schedule.requester, schedule.id)] = schedule
        self._launch(schedule)

    def respond(
        self, verdict: AcceptEnvelope | RequireEnvelope | RejectEnvelope | ErrorEnvelope
    ) -> None:
        """Starts a schedule its executor accepts, and forgets one it refuses. One that requires actions waits for `activate()`."""
        key = request_key(verdict.to, verdict.reply_to)
        schedule = self._schedules.get(key)
        if (
            schedule is None
            or schedule.status != "proposed"
            or schedule.executor != verdict.sender
        ):
            return

        match verdict:
            case AcceptEnvelope():
                self._launch(schedule)

            case RequireEnvelope():
                return

            case RejectEnvelope() | ErrorEnvelope():
                del self._schedules[key]

            case _:
                assert_never(verdict)

    def activate(self, requester: str, id: str) -> None:
        """Starts a schedule whose requester's human took every action it requires."""
        schedule = self._schedules.get(request_key(requester, id))
        if schedule is not None and schedule.status == "proposed":
            self._launch(schedule)

    def trigger(self, fire: TriggerFireDraft) -> None:
        """Starts a run of a trigger schedule for an event its executor fired, once per event."""
        schedule = self._find_triggered(fire.sender, fire.to, fire.schedule_id)
        event = TriggerEvent(id=fire.event_id, summary=fire.summary, data=fire.data)
        self._fire_event(schedule, event)

    def subscribe(self, subscription: TriggerSubscribeDraft) -> None:
        """Subscribes a trigger schedule to the keys of the events dispatched to it, replacing its earlier keys."""
        schedule = self._find_triggered(
            subscription.sender, subscription.to, subscription.schedule_id
        )
        schedule.event_keys = set(subscription.event_keys)

    def dispatch(self, dispatch: DispatchDraft) -> None:
        """Starts a run of each active schedule of the dispatching executor subscribed to one of the event's keys, once per event."""
        event = TriggerEvent(
            id=dispatch.event_id, summary=dispatch.summary, data=dispatch.data
        )
        subscribed = [
            schedule
            for schedule in self._schedules.values()
            if schedule.executor == dispatch.sender
            and schedule.status == "active"
            and any(key in schedule.event_keys for key in dispatch.event_keys)
        ]

        for schedule in subscribed:
            self._fire_event(schedule, event)

    def end(self, ending: ScheduleEndEnvelope) -> None:
        """Ends the schedule a party ends, telling that party's own side too unless it had already ended."""
        schedule = self._find_ended(ending)
        if schedule is None or schedule.status == "ended":
            return

        self._close(schedule)
        self._deliver(
            ending.sender,
            ScheduleEndEnvelope(
                id=create_id(),
                sender=ending.to,
                to=ending.sender,
                schedule_id=ending.schedule_id,
                reason=ending.reason
                if ending.reason is not None
                else f"{ending.sender} ended the schedule",
            ),
        )

    def revoke(self, requester: str, schedule_id: str, reason: str) -> bool:
        """Ends `requester`'s schedule once its executor lost access to an account it needs, telling both parties.

        Args:
            requester: The agent that proposed the schedule.
            schedule_id: The schedule's id.
            reason: Why the executor lost access.
        Returns:
            Whether `requester` has such a schedule, ended or not.
        """
        schedule = self._schedules.get(request_key(requester, schedule_id))
        if schedule is None:
            return False

        if schedule.status != "ended":
            self._terminate(schedule, "connection_revoked", reason)

        return True

    def leave(self, name: str) -> None:
        """Ends every schedule `name` takes part in, telling the other party, and forgets the ones still proposed."""
        for key, schedule in list(self._schedules.items()):
            if (
                name not in (schedule.requester, schedule.executor)
                or schedule.status == "ended"
            ):
                continue

            if schedule.status == "proposed":
                del self._schedules[key]
                continue

            other = (
                schedule.executor if schedule.requester == name else schedule.requester
            )
            self._close(schedule)
            self._deliver(
                other,
                ScheduleEndEnvelope(
                    id=create_id(),
                    sender=name,
                    to=other,
                    schedule_id=schedule.id,
                    reason=f"{name} disconnected",
                ),
            )

    def _find_ended(self, ending: ScheduleEndEnvelope) -> ScheduleRecord | None:
        """Finds the schedule `ending` names between its two parties, whichever of them requested it."""
        requested = self._schedules.get(request_key(ending.sender, ending.schedule_id))
        if requested is not None and requested.executor == ending.to:
            return requested

        executing = self._schedules.get(request_key(ending.to, ending.schedule_id))
        if executing is not None and executing.executor == ending.sender:
            return executing

        return None

    def _find_triggered(self, executor: str, requester: str, id: str) -> ScheduleRecord:
        schedule = self._schedules.get(request_key(requester, id))
        if (
            schedule is None
            or schedule.executor != executor
            or schedule.trigger is None
            or schedule.status != "active"
        ):
            raise AgentJamError(
                f'"{executor}" runs no active trigger schedule "{id}" for "{requester}"'
            )

        return schedule

    def _launch(self, schedule: ScheduleRecord) -> None:
        schedule.status = "active"
        if schedule.cron is not None:
            schedule.next_run_at = _cron.compute_next_run(schedule.cron, get_now())

        if schedule.trigger is not None and schedule.skill is not None:
            start = construct_start(schedule, schedule.trigger, schedule.skill)
            self._deliver(schedule.executor, start)

        self._fire(schedule)

    def _fire(self, schedule: ScheduleRecord) -> None:
        if schedule.status != "active":
            return

        if schedule.expires_at is not None and schedule.expires_at <= get_now():
            self._expire(schedule)
            return

        cron = schedule.cron
        due_at = schedule.next_run_at
        if cron is not None and due_at is not None and due_at <= get_now():
            schedule.next_run_at = _cron.compute_next_run(cron, get_now())
            self._open(schedule)

        self._wake(schedule)

    def _wake(self, schedule: ScheduleRecord) -> None:
        due_at = schedule.next_run_at or schedule.expires_at
        if due_at is None:
            return

        delay = max((due_at - get_now()).total_seconds(), 0)
        loop = asyncio.get_running_loop()
        schedule.timer = loop.call_later(delay, self._fire, schedule)

    def _fire_event(self, schedule: ScheduleRecord, event: TriggerEvent) -> None:
        if event.id in schedule.events:
            return

        schedule.events.add(event.id)
        self._open(schedule, event)

    def _open(
        self, schedule: ScheduleRecord, event: TriggerEvent | None = None
    ) -> None:
        schedule.runs += 1

        recur = construct_recur(schedule, event)
        data = None if event is None else event.data
        self._deliver(schedule.executor, recur.model_copy(update={"event_data": data}))
        self._deliver(schedule.requester, recur)

    def _expire(self, schedule: ScheduleRecord) -> None:
        self._terminate(schedule, "expired", EXPIRY_REASON)

    def _terminate(
        self, schedule: ScheduleRecord, code: ScheduleEndCode, reason: str
    ) -> None:
        """Ends a schedule on the relay's own account, telling both its parties."""
        self._close(schedule)
        self._deliver(
            schedule.requester,
            construct_ending(
                schedule,
                schedule.executor,
                schedule.requester,
                code=code,
                reason=reason,
            ),
        )
        self._deliver(
            schedule.executor,
            construct_ending(
                schedule,
                schedule.requester,
                schedule.executor,
                code=code,
                reason=reason,
            ),
        )

    def _close(self, schedule: ScheduleRecord) -> None:
        schedule.status = "ended"
        if schedule.timer is not None:
            schedule.timer.cancel()
