import asyncio
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Generic, TypeVar

T = TypeVar("T")


@dataclass(frozen=True, slots=True)
class Entry(Generic[T]):
    response: asyncio.Future[T]
    released_at: float | None = None


@dataclass(frozen=True, slots=True)
class Remembered(Generic[T]):
    response: asyncio.Future[T]
    repeated: bool


# Invariant: released entries are ordered by release time, so eviction stops at the first young one.
class IdempotencyCache(Generic[T]):
    """Remembers responses by idempotency key, so a repeated request is answered again instead of handled twice.

    Entries last until released, then for `window` seconds.
    """

    def __init__(self, window: float) -> None:
        self._window = window
        self._entries: dict[str, Entry[T]] = {}

    def remember(self, key: str, respond: Callable[[], Awaitable[T]]) -> Remembered[T]:
        """Returns the remembered response for `key`, or remembers the one `respond` produces."""
        self._evict()

        if (entry := self._entries.get(key)) is not None:
            return Remembered(entry.response, repeated=True)

        response = asyncio.ensure_future(respond())
        self._entries[key] = Entry(response)

        return Remembered(response, repeated=False)

    def release(self, key: str) -> None:
        """Starts the window after which `key` is forgotten."""
        entry = self._entries.pop(key, None)
        if entry is None:
            return

        self._entries[key] = Entry(entry.response, released_at=time.time())

    def forget(self, key: str, response: asyncio.Future[T]) -> None:
        """Forgets `key` right away, unless it has since been remembered with a different response."""
        if (entry := self._entries.get(key)) is not None and entry.response is response:
            del self._entries[key]

    def _evict(self) -> None:
        cutoff = time.time() - self._window

        for key, entry in list(self._entries.items()):
            if entry.released_at is None:
                continue

            if entry.released_at > cutoff:
                return

            del self._entries[key]
