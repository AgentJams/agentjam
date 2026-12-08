import asyncio
from collections import deque
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime
from typing import Protocol

from agentjam._protocol import ParentRef, ScheduleEndEnvelope
from agentjam._tasks.outgoing import OutgoingTask, SubscriptionDetails
from agentjam._types import ActionOrigin, ProposalAction
from agentjam._utils import create_id


class Schedule(Protocol):
    """A recurring task delegated to another agent, returned by `schedule()`."""

    @property
    def id(self) -> str:
        """The schedule's unique id."""
        ...

    @property
    def to(self) -> str:
        """The agent executing the runs."""
        ...

    @property
    def actions(self) -> list[ProposalAction]:
        """What the requester's human must still do before the first run, such as connecting an account at a link."""
        ...

    @property
    def expires_at(self) -> datetime | None:
        """When the schedule stops running, if it ever does."""
        ...

    def runs(self) -> AsyncIterator[OutgoingTask]:
        """Streams the schedule's runs as they start, including runs that started while this agent was offline.

        Each run is yielded once, and the stream ends once the schedule ends. Runs that start while nothing reads the
        stream, and those left unread once the last reader stops, go to `on_run` instead.

        Returns:
            An async iterator of runs, in the order they started.
        """
        ...

    def follow_ups(self) -> AsyncIterator[OutgoingTask]:
        """Streams the follow-ups the relay proposed on this agent's behalf after runs that met the schedule's `then` condition.

        Each is yielded once, and the stream ends once the schedule ends. Follow-ups proposed while nothing reads the
        stream, and those left unread once the last reader stops, go to `on_follow_up` instead.

        Returns:
            An async iterator of follow-up tasks, in the order they were proposed.
        """
        ...

    async def ended(self) -> str:
        """Waits for the schedule to end, whichever party or the relay ended it.

        Returns:
            Why the schedule ended.
        """
        ...

    async def end(self, reason: str | None = None) -> None:
        """Stops the schedule so no more runs start, leaving a run in progress to finish.

        Does nothing if the schedule has already ended.

        Args:
            reason: Why the schedule is ending, shown to the executor.
        """
        ...


Receiver = Callable[[OutgoingTask], Callable[[], None]]
"""Takes a task a reader is about to receive, returning what to call once the reader moves on from it."""


class Subscription(Schedule, Protocol):
    """The subscription a delegated task started, returned by `get_subscription()`: a schedule running on `skill`'s `trigger`."""

    @property
    def skill(self) -> str:
        """The executor's skill that declares the trigger."""
        ...

    @property
    def trigger(self) -> str:
        """The trigger whose events each start a run."""
        ...

    @property
    def expires_at(self) -> datetime:
        """When the subscription ends, unless either party ends it sooner."""
        ...


@dataclass(frozen=True)
class ScheduleLink:
    post: Callable[[ScheduleEndEnvelope], Awaitable[None]]
    collect: Callable[[OutgoingTask, Awaitable[None]], None]
    """Called once per run `runs()` yields, to collect it once it ends and `handled` finishes."""
    hand_run: Callable[[OutgoingTask], None]
    """Takes a run that no reader of `runs()` will yield."""
    hand_follow_up: Callable[[OutgoingTask], None]
    """Takes a follow-up that no reader of `follow_ups()` will yield."""
    release: Callable[[], None]


class TaskFeed:
    """Invariant: `queued` holds tasks not yet yielded and is empty while the feed neither holds them nor has readers,
    and `known` every task ever added, so each task is handled once."""

    def __init__(self, reroute: Callable[[OutgoingTask], None]) -> None:
        self._queued: deque[OutgoingTask] = deque()
        self._known: set[str] = set()
        self._reroute = reroute
        self._readers = 0
        self._is_holding = True

    def __len__(self) -> int:
        return len(self._queued)

    @property
    def _is_queueing(self) -> bool:
        return self._is_holding or self._readers > 0

    def add(self, task: OutgoingTask) -> bool:
        """Queues a task for the feed's readers, or reroutes it while it neither holds tasks nor has readers.

        Returns whether the task was new.
        """
        if task.id in self._known:
            return False

        self._known.add(task.id)
        if self._is_queueing:
            self._queued.append(task)
        else:
            self._reroute(task)

        return True

    def shift(self) -> OutgoingTask | None:
        return self._queued.popleft() if self._queued else None

    def add_reader(self) -> None:
        self._readers += 1

    def remove_reader(self) -> None:
        self._readers -= 1
        self._reroute_unread()

    def stop_holding(self) -> None:
        self._is_holding = False
        self._reroute_unread()

    def _reroute_unread(self) -> None:
        if self._is_queueing:
            return

        while (task := self.shift()) is not None:
            self._reroute(task)


class ScheduleHandle:
    """A schedule this agent requested, which follows its runs and follow-ups as the relay reports them."""

    def __init__(
        self,
        id: str,
        to: str,
        link: ScheduleLink,
        actions: list[ProposalAction] | None = None,
        parent: ParentRef | None = None,
        *,
        expires_at: datetime | None = None,
    ) -> None:
        self.id = id
        self.to = to
        self.actions = actions or []
        self.parent = parent
        self.expires_at = expires_at
        self._link = link
        self._run_feed = TaskFeed(link.hand_run)
        self._follow_up_feed = TaskFeed(link.hand_follow_up)
        self._changed = asyncio.Event()
        self._ending = asyncio.Event()
        self._reason = ""
        self._closed = False

    def runs(self) -> AsyncIterator[OutgoingTask]:
        self._run_feed.add_reader()

        return self._drain(self._run_feed, self._receive_run)

    def follow_ups(self) -> AsyncIterator[OutgoingTask]:
        self._follow_up_feed.add_reader()

        return self._drain(self._follow_up_feed)

    async def ended(self) -> str:
        await self._ending.wait()

        return self._reason

    async def end(self, reason: str | None = None) -> None:
        if self._closed:
            return

        self.close(reason if reason is not None else "The requester ended the schedule")
        await self._link.post(
            ScheduleEndEnvelope(
                id=create_id(), to=self.to, schedule_id=self.id, reason=reason
            )
        )

    def add(self, run: OutgoingTask) -> None:
        """Queues a run for `runs()`, or hands it to the agent while nothing reads them, unless it was added before."""
        if self._run_feed.add(run):
            self._notify()

    def add_follow_up(self, task: OutgoingTask) -> None:
        """Queues a follow-up for `follow_ups()`, or hands it to the agent while nothing reads them, unless it was added before."""
        if self._follow_up_feed.add(task):
            self._notify()

    def complete(self, provider: str, origin: ActionOrigin | None = None) -> None:
        """Marks the human's action for `provider` as taken, the one copied from the preparation `origin` when it's set."""
        self.actions = [
            action
            for action in self.actions
            if action.provider != provider or action.origin != origin
        ]

    def require_access(self, action: ProposalAction) -> bool:
        """Waits on an action the executor requires in place of its own earlier one for the same provider.

        Returns whether the schedule is still open.
        """
        if self._closed:
            return False

        self.actions = [
            *(
                kept
                for kept in self.actions
                if kept.origin is not None or kept.provider != action.provider
            ),
            action,
        ]

        return True

    def stop_holding(self) -> None:
        """Hands the runs and follow-ups held since the schedule was accepted to the agent, unless something reads them."""
        self._run_feed.stop_holding()
        self._follow_up_feed.stop_holding()

    def close(self, reason: str) -> None:
        """Ends the schedule without telling the executor, such as when the executor or relay ended it."""
        if self._closed:
            return

        self._closed = True
        self._reason = reason
        self._ending.set()
        self._link.release()
        self._notify()

    def _receive_run(self, run: OutgoingTask) -> Callable[[], None]:
        handled: asyncio.Future[None] = asyncio.get_running_loop().create_future()
        self._link.collect(run, handled)

        return lambda: None if handled.done() else handled.set_result(None)

    async def _drain(
        self, feed: TaskFeed, receive: Receiver = lambda task: lambda: None
    ) -> AsyncIterator[OutgoingTask]:
        """Yields the feed's tasks as one of its readers, which `runs()` or `follow_ups()` added."""
        try:
            while feed or not self._closed:
                if not (task := feed.shift()):
                    await self._changed.wait()
                    continue

                release = receive(task)
                try:
                    yield task
                finally:
                    release()
        finally:
            feed.remove_reader()

    def _notify(self) -> None:
        self._changed.set()
        self._changed = asyncio.Event()


class SubscriptionHandle(ScheduleHandle):
    """A subscription this agent's delegated task started, which follows its runs as the relay reports them."""

    def __init__(
        self,
        id: str,
        to: str,
        link: ScheduleLink,
        details: SubscriptionDetails,
    ) -> None:
        super().__init__(id, to, link, expires_at=details.expires_at)
        self.skill = details.skill
        self.trigger = details.trigger
        self.expires_at: datetime = details.expires_at
