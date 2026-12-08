import asyncio
from collections.abc import Awaitable, Callable
from contextlib import suppress
from dataclasses import dataclass
from datetime import UTC, datetime
from functools import partial
from typing import Any

from agentjam._connections import CredentialSource
from agentjam._errors import AgentJamError
from agentjam._types import JsonObject, JsonSchema, StopReason, TriggerSchedule
from agentjam._utils import format_time, logger, spawn
from agentjam._watermarks import WatermarkStore

ErrorHandler = Callable[[Exception], None]

MAX_SUMMARY_LENGTH = 1000


@dataclass(frozen=True, kw_only=True)
class Polling:
    connection: CredentialSource
    watermarks: WatermarkStore
    poll_interval_minutes: float
    on_error: ErrorHandler


class Watermark:
    """A schedule's polling progress, which stops being saved once its polling stops."""

    def __init__(
        self,
        value: JsonObject,
        save: Callable[[JsonObject], Awaitable[None]],
        stopped: asyncio.Event,
    ) -> None:
        self._value = value
        self._save = save
        self._stopped = stopped

    @property
    def current(self) -> JsonObject:
        return self._value

    async def advance(self, **changes: Any) -> None:
        """Merges `changes` into the watermark and saves it, unless polling stopped.

        A stopped schedule's `fire` does nothing, so the session that took it over must still fire what this one saw.
        """
        if self._stopped.is_set():
            return

        self._value = {**self._value, **changes}
        await self._save(self._value)


def construct_interval_property(target: str) -> JsonSchema:
    return {
        "type": "integer",
        "minimum": 1,
        "maximum": 60,
        "description": f"How often to check for {target}, in minutes",
    }


def get_interval(schedule: TriggerSchedule, polling: Polling) -> float:
    interval = schedule.config.get("pollIntervalMinutes")

    return float(interval) if interval is not None else polling.poll_interval_minutes


def truncate_summary(summary: str) -> str:
    return summary[:MAX_SUMMARY_LENGTH]


def parse_time(text: str) -> datetime:
    return datetime.fromisoformat(text)


def compute_now() -> str:
    return format_time(datetime.now(UTC))


def log_error(error: Exception) -> None:
    logger.error("%s", error, exc_info=error)


async def wait_for_interval(stopped: asyncio.Event, minutes: float) -> None:
    with suppress(TimeoutError):
        async with asyncio.timeout(minutes * 60):
            await stopped.wait()


async def poll_schedule(
    *,
    schedule: TriggerSchedule,
    watermarks: WatermarkStore,
    initial: JsonObject,
    interval_minutes: float,
    target: str,
    on_error: ErrorHandler,
    poll: Callable[[Watermark], Awaitable[None]],
) -> Callable[[StopReason], None]:
    """Polls for a schedule's events now and `interval_minutes` after each poll ends, returning what stops it.

    It polls from the watermark `watermarks` holds for the schedule, or `initial` the first time, which it saves right away.
    """
    key = f"{schedule.sender}/{schedule.id}"
    stored = await watermarks.get(key)
    if not stored:
        await watermarks.set(key, initial)

    stopped = asyncio.Event()
    watermark = Watermark(
        {**initial, **(stored or {})}, partial(watermarks.set, key), stopped
    )

    async def poll_repeatedly() -> None:
        while not stopped.is_set():
            try:
                await poll(watermark)
            except Exception as error:
                failure = AgentJamError(f"Couldn't check {target}: {error}")
                failure.__cause__ = error
                on_error(failure)

            await wait_for_interval(stopped, interval_minutes)

    spawn(poll_repeatedly())

    def stop(_: StopReason) -> None:
        stopped.set()

    return stop
