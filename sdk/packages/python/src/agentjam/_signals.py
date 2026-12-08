import asyncio
import inspect
from collections.abc import Awaitable, Callable, Iterable
from typing import TypeVar

T = TypeVar("T")

AbortListener = Callable[[BaseException], None]


class Signal:
    """Fires once with the reason some work must stop, like a JS `AbortSignal`."""

    def __init__(self) -> None:
        self._reason: BaseException | None = None
        self._listeners: list[AbortListener] = []
        self._fired = asyncio.Event()

    @property
    def aborted(self) -> bool:
        return self._reason is not None

    @property
    def reason(self) -> BaseException | None:
        return self._reason

    def abort(self, reason: BaseException) -> None:
        if self._reason is not None:
            return

        self._reason = reason
        self._fired.set()
        for listener in self._listeners.copy():
            listener(reason)

        self._listeners.clear()

    def on_abort(self, listener: AbortListener) -> Callable[[], None]:
        """Calls `listener` once this signal aborts, and returns a function removing it."""
        if self._reason is not None:
            listener(self._reason)
            return lambda: None

        self._listeners.append(listener)

        def remove() -> None:
            if listener in self._listeners:
                self._listeners.remove(listener)

        return remove

    def raise_if_aborted(self) -> None:
        if self._reason is not None:
            raise self._reason

    async def wait(self) -> BaseException:
        await self._fired.wait()
        assert self._reason is not None, "A fired signal always has a reason"

        return self._reason

    @classmethod
    def any(cls, signals: Iterable["Signal | None"]) -> "Signal":
        """Returns a signal that aborts as soon as any of `signals` does."""
        combined = cls()
        for signal in signals:
            if signal is not None:
                signal.on_abort(combined.abort)

        return combined


async def guard(work: Awaitable[T], signal: Signal | None) -> T:
    """Awaits `work`, cancelling it and raising the signal's reason once `signal` aborts."""
    if signal is None:
        return await work

    if signal.aborted and inspect.iscoroutine(work):
        work.close()

    signal.raise_if_aborted()
    task = asyncio.ensure_future(work)

    def cancel(_: BaseException) -> None:
        task.cancel()

    remove = signal.on_abort(cancel)

    try:
        return await task
    except asyncio.CancelledError:
        current = asyncio.current_task()
        if signal.reason is None or (current is not None and current.cancelling()):
            raise

        raise signal.reason from None
    finally:
        remove()
