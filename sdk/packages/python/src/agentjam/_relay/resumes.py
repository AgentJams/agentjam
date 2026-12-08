from dataclasses import dataclass
from typing import TypeAlias

from agentjam._errors import ReassignedError
from agentjam._protocol import ProposeEnvelope, RecurEnvelope
from agentjam._relay.base import Draft
from agentjam._relay.sessions import Member, request_key

MAX_MOVES = 3

Started: TypeAlias = ProposeEnvelope | RecurEnvelope
"""A proposed task or a schedule's run, as the relay delivered it to its executor."""


# Invariant: `executor` runs the open task's latest attempt, and a moving task waits for another session of its executor.
@dataclass(eq=False)
class ResumableTask:
    started: Started
    executor: Member
    attempt: int = 1
    is_accepted: bool = False
    is_moving: bool = False

    @property
    def requester(self) -> str:
        return self.started.sender

    @property
    def id(self) -> str:
        if isinstance(self.started, RecurEnvelope):
            return self.started.task_id

        return self.started.id


@dataclass(frozen=True)
class ReleasedTask:
    requester: str
    id: str


@dataclass(frozen=True)
class MovedTask:
    """A task or run that moved to another session of its executor, by its requester and id, with what to deliver
    there."""

    requester: str
    id: str
    envelope: Started


class ResumeLedger:
    """The tasks and runs of resumable skills routed through a `MemoryRelay`, which move to another session of their
    executor once the session running them drains or closes, as the network moves them."""

    def __init__(self) -> None:
        self._tasks: dict[str, ResumableTask] = {}
        self._moved_to: dict[str, Member] = {}

    def start(self, started: Started, executor: Member) -> None:
        """Follows a task its executor still has to accept, or a run, which starts accepted."""
        task = ResumableTask(
            started, executor, is_accepted=isinstance(started, RecurEnvelope)
        )
        self._tasks[request_key(task.requester, task.id)] = task

    def accept(self, requester: str, id: str) -> None:
        if task := self._tasks.get(request_key(requester, id)):
            task.is_accepted = True

    def end(self, requester: str, id: str) -> None:
        self._tasks.pop(request_key(requester, id), None)

    def commit(self, requester: str, id: str) -> None:
        """Keeps a task that committed to an irreversible action with its session, as the network never moves one."""
        self._tasks.pop(request_key(requester, id), None)

    def release(self, member: Member) -> list[ReleasedTask]:
        """Marks the accepted tasks `member` runs that haven't moved too often to move to another session, and returns
        them by requester and id."""
        released = [
            task
            for task in self._tasks.values()
            if task.executor is member
            and task.is_accepted
            and task.attempt <= MAX_MOVES
        ]
        for task in released:
            task.is_moving = True

        return [ReleasedTask(task.requester, task.id) for task in released]

    def claim(self, member: Member) -> list[MovedTask]:
        """Moves the tasks waiting for another session of `member`'s agent to it, returning each as its next attempt."""
        moving = [
            task
            for task in self._tasks.values()
            if task.is_moving
            and task.executor.name == member.name
            and task.executor is not member
        ]
        for task in moving:
            task.executor = member
            task.attempt += 1
            task.is_moving = False
            self._moved_to[request_key(task.requester, task.id)] = member

        return [
            MovedTask(
                task.requester,
                task.id,
                task.started.model_copy(
                    update={"resumed": True, "attempt": task.attempt}
                ),
            )
            for task in moving
        ]

    def assert_current(self, envelope: Draft, sender: Member) -> None:
        """Checks that an envelope about a task that moved comes from the session it moved to, even once it ended.

        Raises:
            ReassignedError: If the task moved from `sender` to another session.
        """
        task_id = getattr(envelope, "task_id", None)
        requester = getattr(envelope, "to", None)
        if not isinstance(task_id, str) or not isinstance(requester, str):
            return

        executor = self._moved_to.get(request_key(requester, task_id))
        if executor is None or executor.name != sender.name or executor is sender:
            return

        raise ReassignedError(f'Task "{task_id}" moved to another session')
