import asyncio
from collections.abc import Awaitable, Callable
from typing import Any, TypeVar

from agentjam._utils import spawn

T = TypeVar("T")


def retrieve(future: asyncio.Future[Any]) -> None:
    """Marks a finished future's error as handled, so asyncio doesn't log it as never retrieved."""
    if not future.cancelled():
        future.exception()


class SerialQueue:
    """Runs steps one at a time, in the order they were queued, whether or not earlier ones failed."""

    def __init__(self) -> None:
        self._last: asyncio.Task[Any] | None = None

    def enqueue(self, step: Callable[[], Awaitable[T]]) -> asyncio.Task[T]:
        """Queues `step` after every earlier one, returning the task that runs it."""
        task = spawn(self._run_after(self._last, step))
        task.add_done_callback(retrieve)
        self._last = task

        return task

    async def wait(self) -> None:
        """Waits for every step queued so far to finish, without raising their errors."""
        if self._last is not None:
            await asyncio.wait([self._last])

    @staticmethod
    async def _run_after(
        previous: asyncio.Task[Any] | None, step: Callable[[], Awaitable[T]]
    ) -> T:
        if previous is not None:
            await asyncio.wait([previous])

        return await step()
