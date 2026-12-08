import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass

from agentjam._connections import ConnectionHolder
from agentjam._signals import Signal, guard

FIRST_ACCESS_CHECK = 5.0

MAX_ACCESS_CHECK = 60.0


@dataclass(frozen=True, kw_only=True)
class AccessOptions:
    """What a task's `require_access()` asks the human for."""

    reason: str
    """What the human must do, shown to them beside the link, such as "Give the app access to acme/api"."""
    verify: Callable[[], Awaitable[bool] | bool]
    """Checks whether the task has the access it needs yet, such as by fetching the repository it lacked."""
    url: str | None = None
    """Where the human grants the access. Defaults to the connection's own page for it, or else a fresh consent link."""


@dataclass(frozen=True)
class AccessWait:
    """A task waiting on access to `provider` through its holder's connection, which is its schedule's for a run."""

    provider: str
    holder: ConnectionHolder
    proposal_id: str


def compute_next_check(delay: float) -> float:
    return min(delay * 2, MAX_ACCESS_CHECK)


def compute_wait_key(provider: str, holder: ConnectionHolder) -> tuple[str, str, str]:
    return provider, holder.requester, holder.id


class AccessWaiter:
    """One task's wait on access, woken early once its holder's connection is ready, even between its checks."""

    def __init__(self, proposal_id: str, close: Callable[[], None]) -> None:
        self.proposal_id = proposal_id
        self.close = close
        self._woken = False
        self._resume: Callable[[], None] | None = None

    def wake(self) -> None:
        if self._resume is None:
            self._woken = True
        else:
            self._resume()

    async def sleep(self, delay: float, signal: Signal) -> bool:
        """Waits `delay` seconds, or less once `wake()` is called, returning whether a ready connection woke it.

        It returns at once when `wake()` was called since the last wait, and raises the signal's reason once it aborts.
        """
        signal.raise_if_aborted()

        if self._woken:
            self._woken = False

            return True

        loop = asyncio.get_running_loop()
        woken: asyncio.Future[bool] = loop.create_future()

        def settle(value: bool) -> None:
            if not woken.done():
                woken.set_result(value)

        timer = loop.call_later(delay, settle, False)
        self._resume = lambda: settle(True)

        try:
            return await guard(woken, signal)
        finally:
            timer.cancel()
            self._resume = None


class AccessWaits:
    """Tracks the tasks waiting on access, so a provider's connection becoming ready or relinked reaches each of them."""

    def __init__(self) -> None:
        self._waiters: dict[tuple[str, str, str], dict[AccessWaiter, None]] = {}

    async def poll(
        self,
        wait: AccessWait,
        signal: Signal,
        check: Callable[[bool], Awaitable[bool]],
    ) -> None:
        """Calls `check` after each wait, backing off from 5 seconds to a minute apart, until it returns True.

        A ready connection ends a wait early, and `check` hears whether one woke it. Raises the signal's reason once it aborts.
        """
        waiter = self._open(wait)

        try:
            delay = FIRST_ACCESS_CHECK
            while True:
                if await check(await waiter.sleep(delay, signal)):
                    return

                delay = compute_next_check(delay)
        finally:
            waiter.close()

    def wake(self, provider: str, holder: ConnectionHolder) -> None:
        for waiter in self._find_waiters(provider, holder):
            waiter.wake()

    def list_waiting(self, provider: str, holder: ConnectionHolder) -> list[str]:
        """Lists the ids of the tasks waiting on access to `provider` through `holder`'s connection."""
        ids = [waiter.proposal_id for waiter in self._find_waiters(provider, holder)]

        return list(dict.fromkeys(ids))

    def _open(self, wait: AccessWait) -> AccessWaiter:
        key = compute_wait_key(wait.provider, wait.holder)
        waiters = self._waiters.get(key, {})

        def close() -> None:
            waiters.pop(waiter, None)
            if not waiters:
                self._waiters.pop(key, None)

        waiter = AccessWaiter(wait.proposal_id, close)
        waiters[waiter] = None
        self._waiters[key] = waiters

        return waiter

    def _find_waiters(
        self, provider: str, holder: ConnectionHolder
    ) -> list[AccessWaiter]:
        return list(self._waiters.get(compute_wait_key(provider, holder), ()))
