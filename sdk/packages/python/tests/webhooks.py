import asyncio
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from typing import overload

import pytest
import time_machine

from agentjam import _polling
from agentjam._any_of import AnyOfConnection, AnyOfCredentials
from agentjam._connections import CredentialSource
from agentjam._types import (
    Account,
    ConnectionFetch,
    JsonObject,
    SecretConnection,
    StopReason,
    Trigger,
    TriggerActivation,
    TriggerEvent,
    TriggerSchedule,
)
from agentjam._utils import format_time, resolve_value

START = datetime(2026, 3, 2, 9, tzinfo=UTC)


def compute_minutes_in(minutes: float) -> str:
    return format_time(START + timedelta(minutes=minutes))


async def settle() -> None:
    for _ in range(100):
        await asyncio.sleep(0)


class PollClock:
    """Moves the wall clock through poll intervals as `advance()` passes them, like fake timers."""

    def __init__(self, traveller: time_machine.Traveller) -> None:
        self._traveller = traveller
        self._now = START
        self._timers: list[tuple[datetime, asyncio.Future[None]]] = []

    def set_time(self, moment: datetime) -> None:
        self._now = moment
        self._traveller.move_to(moment)

    async def wait(self, stopped: asyncio.Event, minutes: float) -> None:
        timer = asyncio.get_running_loop().create_future()
        self._timers.append((self._now + timedelta(minutes=minutes), timer))
        stop = asyncio.ensure_future(stopped.wait())

        await asyncio.wait([timer, stop], return_when=asyncio.FIRST_COMPLETED)
        stop.cancel()

    async def advance(self, minutes: float) -> None:
        target = self._now + timedelta(minutes=minutes)
        await settle()

        while due := sorted(
            (entry for entry in self._timers if entry[0] <= target),
            key=lambda entry: entry[0],
        ):
            moment, timer = due[0]
            self._timers.remove(due[0])
            self.set_time(moment)
            timer.set_result(None)
            await settle()

        self.set_time(target)


class FakeContext:
    def __init__(self, account: Account | None = None) -> None:
        self.fired: list[TriggerEvent] = []
        self._account = account

    async def fire(self, event: TriggerEvent) -> None:
        self.fired.append(event)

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
        return "token"

    async def account(self, connection: CredentialSource) -> Account | None:
        return self._account

    def connection_fetch(self, connection: SecretConnection) -> ConnectionFetch:
        raise AssertionError("triggers don't send connection requests")

    async def connection_config(self, connection: SecretConnection) -> dict[str, str]:
        return {}


class Activations:
    def __init__(self, clock: PollClock) -> None:
        self._clock = clock
        self._stops: list[TriggerActivation] = []

    async def activate(
        self, trigger: Trigger, config: JsonObject, context: FakeContext
    ) -> TriggerActivation:
        activation = await resolve_value(
            trigger.on_schedule_active(construct_schedule(config), context)
        )
        assert activation is not None
        self._stops.append(activation)
        await settle()

        return activation

    async def stop(self, activation: TriggerActivation, reason: StopReason) -> None:
        assert activation.stop is not None
        await resolve_value(activation.stop(reason))

    async def stop_all(self) -> None:
        for activation in self._stops:
            await self.stop(activation, "closing")

        await settle()


def construct_schedule(config: JsonObject) -> TriggerSchedule:
    return TriggerSchedule.model_validate(
        {
            "id": "s1",
            "from": "alice",
            "principal": "guest:alice",
            "text": "Watch",
            "skill": "watch",
            "trigger": "event",
            "config": config,
        }
    )


@contextmanager
def travel_polls(monkeypatch: pytest.MonkeyPatch) -> Iterator[PollClock]:
    """Freezes the wall clock at `START`, moving it only through the poll intervals `PollClock.advance()` passes."""
    with time_machine.travel(START, tick=False) as traveller:
        poll_clock = PollClock(traveller)
        monkeypatch.setattr(_polling, "wait_for_interval", poll_clock.wait)
        yield poll_clock
