from copy import deepcopy
from typing import Protocol

from agentjam._types import JsonObject


class WatermarkStore(Protocol):
    """Where polling triggers keep each schedule's progress, such as the last event they fired.

    A session that takes a schedule over, or a restarted one, resumes where the last left off.
    Back it with your database in production.
    """

    async def get(self, key: str) -> JsonObject | None:
        """Reads a schedule's watermark.

        Args:
            key: Identifies the schedule, as `<requester>/<schedule id>`.

        Returns:
            The watermark last set for the schedule, or None before the first.
        """
        ...

    async def set(self, key: str, watermark: JsonObject) -> None:
        """Replaces a schedule's watermark.

        Args:
            key: Identifies the schedule, as `<requester>/<schedule id>`.
            watermark: The schedule's progress, a JSON object of a few hundred bytes.
        """
        ...


class MemoryWatermarkStore:
    """A `WatermarkStore` in this process's memory, for tests. Its watermarks are lost when the process exits."""

    def __init__(self) -> None:
        self._watermarks: dict[str, JsonObject] = {}

    async def get(self, key: str) -> JsonObject | None:
        """Reads a schedule's watermark.

        Args:
            key: Identifies the schedule, as `<requester>/<schedule id>`.

        Returns:
            The watermark last set for the schedule, or None before the first.
        """
        return self._watermarks.get(key)

    async def set(self, key: str, watermark: JsonObject) -> None:
        """Replaces a schedule's watermark with a copy of `watermark`.

        Args:
            key: Identifies the schedule, as `<requester>/<schedule id>`.
            watermark: The schedule's progress.
        """
        self._watermarks[key] = deepcopy(watermark)
