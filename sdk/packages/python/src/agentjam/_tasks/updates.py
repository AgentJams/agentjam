import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress
from typing import TYPE_CHECKING, Any, Protocol

from agentjam._protocol import UpdateEnvelope
from agentjam._types import UpdateEvent, UpdateStatus

if TYPE_CHECKING:
    from agentjam._tasks.outgoing import OutgoingTask


class _UpdateSender(Protocol):
    async def update(
        self,
        text: str,
        *,
        status: UpdateStatus | None = None,
        key: str | None = None,
        group: str | None = None,
    ) -> Any: ...


def to_update_event(envelope: UpdateEnvelope) -> UpdateEvent:
    return UpdateEvent(
        text=envelope.text,
        key=envelope.key or envelope.id,
        status=envelope.status or "completed",
        group=envelope.group,
    )


class TaskUpdate:
    """A progress update sent to the requester, which revises it in place each time it's called."""

    def __init__(
        self,
        task: _UpdateSender,
        key: str,
        *,
        text: str,
        status: UpdateStatus | None,
        group: str | None,
    ) -> None:
        self._task = task
        self._text = text
        self._status = status
        self._group = group
        self.key = key
        """The key the update's revisions share."""

    async def update(self, text: str) -> None:
        """Replaces the update's text, keeping its status. Does nothing once the task has ended.

        Args:
            text: The update's new text.
        """
        await self._revise(text, self._status)

    async def complete(self, text: str | None = None) -> None:
        """Settles the update as completed. Does nothing once the task has ended.

        Args:
            text: The update's new text, such as "Edited main.ts". Defaults to its current text.
        """
        await self._revise(text or self._text, "completed")

    async def fail(self, text: str | None = None) -> None:
        """Settles the update as failed. Does nothing once the task has ended.

        Args:
            text: The update's new text, such as "Couldn't edit main.ts". Defaults to its current text.
        """
        await self._revise(text or self._text, "failed")

    async def _revise(self, text: str, status: UpdateStatus | None) -> None:
        self._text = text
        self._status = status
        await self._task.update(text, status=status, key=self.key, group=self._group)


@asynccontextmanager
async def settle_step(
    update: TaskUpdate, done: str | None
) -> AsyncIterator[TaskUpdate]:
    """Yields a working update, then completes it with `done`, or fails it once the block raises, unless the block settled it."""
    try:
        yield update
    except Exception:
        # WARNING: failing to send the failed revision must not hide the error the block raised.
        if update._status == "working":
            with suppress(Exception):
                await update.fail()

        raise

    if update._status == "working":
        await update.complete(done)


class ProgressForwarder:
    """Passes a delegated task's updates up to the task it was delegated as part of, grouped under the delegate."""

    def __init__(self, above: _UpdateSender, delegate: "OutgoingTask") -> None:
        self._above = above
        self._delegate = delegate
        # Invariant: maps each forwarded key whose latest revision is still working to that revision's text.
        self._working: dict[str, str] = {}
        self._sending = asyncio.Lock()

    async def forward(self, update: UpdateEvent) -> None:
        key = f"{self._delegate.id}/{update.key}"
        text = f"{update.group}: {update.text}" if update.group else update.text

        if update.status == "working":
            self._working[key] = text
        else:
            self._working.pop(key, None)

        await self._send(key, text, update.status)

    async def settle(self) -> None:
        """Waits for the delegated task to end, then settles its updates still working as completed or failed alongside it."""
        status: UpdateStatus = "completed"
        try:
            await self._delegate.result()
        except Exception:
            status = "failed"

        leftover, self._working = self._working, {}
        for key, text in leftover.items():
            await self._send(key, text, status)

    async def _send(self, key: str, text: str, status: UpdateStatus) -> None:
        async with self._sending:
            await self._above.update(
                text, status=status, key=key, group=self._delegate.to
            )
