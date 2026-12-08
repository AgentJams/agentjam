import asyncio
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from typing import Any, overload

from agentjam._any_of import AnyOfConnection, AnyOfCredentials
from agentjam._connections import CredentialSource
from agentjam._errors import AgentJamError
from agentjam._inputs import ValueProblem, parse_trigger_value
from agentjam._protocol import (
    TriggerFireDraft,
    TriggerSubscribeDraft,
    WatchedSchedule,
)
from agentjam._relay.base import TriggerListing
from agentjam._tasks.incoming import ConnectionAccess
from agentjam._tasks.serial import SerialQueue
from agentjam._types import (
    Account,
    ConnectionFetch,
    SecretConnection,
    SkillHandler,
    StopReason,
    TriggerActivation,
    TriggerEvent,
    TriggerHandler,
    TriggerSchedule,
)
from agentjam._utils import create_id, resolve_value, spawn

STOP_TIMEOUT = 30.0


def parse_schedule(
    trigger: TriggerHandler, schedule: TriggerSchedule
) -> TriggerSchedule:
    """Parses a schedule's config with its trigger's config schema, when that's a pydantic type."""
    if trigger.config is None or isinstance(trigger.config, dict):
        return schedule

    parsed = parse_trigger_value(
        schedule.trigger, "config", trigger.config, schedule.config
    )
    if isinstance(parsed, ValueProblem):
        raise AgentJamError(parsed.problem)

    return schedule.model_copy(update={"config": parsed.value})


@dataclass(frozen=True)
class TriggerLink:
    post: Callable[[TriggerFireDraft | TriggerSubscribeDraft], Awaitable[None]]
    access_of: Callable[[TriggerSchedule], ConnectionAccess]
    on_error: Callable[[Exception], None]


class Watch:
    def __init__(self, schedule: TriggerSchedule) -> None:
        self.schedule = schedule
        self.stopped = False
        self.activation: asyncio.Task[TriggerActivation | None] | None = None


class ScheduleContext:
    """What a trigger's `on_schedule_active` can use on behalf of its schedule."""

    def __init__(
        self, access: ConnectionAccess, fire: Callable[[TriggerEvent], Awaitable[None]]
    ) -> None:
        self._access = access
        self._fire = fire

    async def fire(self, event: TriggerEvent) -> None:
        await self._fire(event)

    @overload
    async def credentials(  # type: ignore[overload-overlap]
        self, connection: AnyOfConnection
    ) -> AnyOfCredentials: ...

    @overload
    async def credentials(
        self, connection: CredentialSource, name: str | None = None
    ) -> str: ...

    async def credentials(
        self, connection: CredentialSource, name: str | None = None
    ) -> str | AnyOfCredentials:
        return await self._access.credentials(connection, name)

    async def account(self, connection: CredentialSource) -> Account | None:
        return await self._access.account(connection)

    def connection_fetch(self, connection: SecretConnection) -> ConnectionFetch:
        return self._access.connection_fetch(connection)

    async def connection_config(self, connection: SecretConnection) -> dict[str, str]:
        return await self._access.connection_config(connection)


def compute_key(requester: str, schedule_id: str) -> str:
    return f"{requester}/{schedule_id}"


class TriggerRunner:
    """Activates the triggers of the schedules this agent executes, until each schedule ends or this agent closes.

    Each trigger runs from when its schedule becomes active or this agent connects, and dropped connections don't stop it.
    Invariant: `watches` holds every schedule whose `on_schedule_active` was called and hasn't stopped or raised.
    """

    def __init__(
        self, skills: Sequence[SkillHandler[Any, Any]], link: TriggerLink
    ) -> None:
        self._skills = skills
        self._link = link
        self._watches: dict[str, Watch] = {}
        self._syncing = SerialQueue()
        self._endings: list[set[str]] = []
        """For each pending sync, the schedules that ended since it was requested, which it mustn't restart."""

    @property
    def declared(self) -> bool:
        """Whether any skill declares a trigger."""
        return any(skill.triggers for skill in self._skills)

    def offers(self, skill: str | None, trigger: str) -> bool:
        return self._find_trigger(skill, trigger) is not None

    def activate(self, schedule: TriggerSchedule) -> None:
        """Activates the schedule's trigger, unless this session already watches the schedule."""
        key = compute_key(schedule.sender, schedule.id)
        if key in self._watches:
            return

        trigger = self._find_trigger(schedule.skill, schedule.trigger)
        if trigger is None:
            self._link.on_error(
                AgentJamError(
                    f'Schedule {schedule.id} runs on the "{schedule.trigger}" trigger, which the "{schedule.skill}" skill doesn\'t declare'
                )
            )

            return

        watch = Watch(schedule)

        async def fire(event: TriggerEvent) -> None:
            if watch.stopped:
                return

            await self._link.post(
                TriggerFireDraft(
                    id=create_id(),
                    to=schedule.sender,
                    schedule_id=schedule.id,
                    event_id=event.id,
                    summary=event.summary,
                    data=event.data,
                )
            )

        context = ScheduleContext(self._link.access_of(schedule), fire)
        self._watches[key] = watch
        watch.activation = spawn(
            self._run_activation(key, watch, trigger, schedule, context)
        )
        spawn(self._subscribe(schedule, watch))

    async def stop(self, requester: str, schedule_id: str, reason: StopReason) -> bool:
        """Stops watching the schedule `schedule_id` that `requester` requested, waiting up to 30 seconds for its `stop`.

        Returns whether this session watched the schedule.
        """
        key = compute_key(requester, schedule_id)
        for ended in self._endings:
            ended.add(key)

        return await self._halt(key, reason)

    async def stop_all(self, reason: StopReason) -> None:
        await asyncio.gather(*(self._halt(key, reason) for key in list(self._watches)))

    def list_watched(self) -> list[WatchedSchedule]:
        return [
            WatchedSchedule(
                requester=watch.schedule.sender, schedule_id=watch.schedule.id
            )
            for watch in self._watches.values()
        ]

    def sync(
        self, list_schedules: Callable[[], Awaitable[TriggerListing | None]]
    ) -> asyncio.Task[list[WatchedSchedule]]:
        """Activates the triggers of the listed schedules, and stops watching those that were watched but are neither listed nor reported ended.

        A `list_schedules` that returns None can't list schedules, so nothing changes.

        Args:
            list_schedules: Lists the active schedules, and which of the watched ones ended.
        Returns:
            The task that syncs, which returns the schedules `list_schedules` reported ended, for the caller to stop.
        """
        ended: set[str] = set()
        self._endings.append(ended)

        return self._syncing.enqueue(lambda: self._reconcile(list_schedules, ended))

    async def _run_activation(
        self,
        key: str,
        watch: Watch,
        trigger: TriggerHandler,
        schedule: TriggerSchedule,
        context: ScheduleContext,
    ) -> TriggerActivation | None:
        try:
            parsed = parse_schedule(trigger, schedule)

            return await resolve_value(trigger.on_schedule_active(parsed, context))
        except Exception as error:
            if self._watches.get(key) is watch:
                del self._watches[key]

            self._link.on_error(error)

            return None

    async def _subscribe(self, schedule: TriggerSchedule, watch: Watch) -> None:
        assert watch.activation is not None, (
            "A watch's activation starts before it subscribes"
        )
        activation = await watch.activation
        if activation is None or activation.event_keys is None or watch.stopped:
            return

        try:
            await self._link.post(
                TriggerSubscribeDraft(
                    id=create_id(),
                    to=schedule.sender,
                    schedule_id=schedule.id,
                    event_keys=activation.event_keys,
                )
            )
        except Exception as error:
            self._link.on_error(error)

    async def _reconcile(
        self,
        list_schedules: Callable[[], Awaitable[TriggerListing | None]],
        ended: set[str],
    ) -> list[WatchedSchedule]:
        running = set(self._watches)

        try:
            listing = await list_schedules()
            if listing is None:
                return []

            reported = {
                *(compute_key(each.sender, each.id) for each in listing.schedules),
                *(
                    compute_key(each.requester, each.schedule_id)
                    for each in listing.ended
                ),
            }
            for schedule in listing.schedules:
                if compute_key(schedule.sender, schedule.id) not in ended:
                    self.activate(schedule)

            await asyncio.gather(
                *(self._halt(key, "handover") for key in running if key not in reported)
            )

            return listing.ended
        except Exception as error:
            self._link.on_error(error)

            return []
        finally:
            self._endings = [
                pending for pending in self._endings if pending is not ended
            ]

    async def _halt(self, key: str, reason: StopReason) -> bool:
        watch = self._watches.pop(key, None)
        if watch is None:
            return False

        watch.stopped = True
        stopping = spawn(self._stop_activation(watch, reason))
        _, pending = await asyncio.wait([stopping], timeout=STOP_TIMEOUT)
        if pending:
            self._link.on_error(
                AgentJamError(
                    f"The trigger of schedule {key} didn't stop within {STOP_TIMEOUT:g} seconds"
                )
            )

        return True

    async def _stop_activation(self, watch: Watch, reason: StopReason) -> None:
        try:
            assert watch.activation is not None, (
                "A watch's activation starts once it's stored"
            )
            activation = await watch.activation
            if activation is not None and activation.stop is not None:
                await resolve_value(activation.stop(reason))
        except Exception as error:
            self._link.on_error(error)

    def _find_trigger(self, skill: str | None, trigger: str) -> TriggerHandler | None:
        handler = next((known for known in self._skills if known.name == skill), None)
        if handler is None or handler.triggers is None:
            return None

        return handler.triggers.get(trigger)
