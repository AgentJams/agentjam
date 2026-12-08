from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field

from agentjam._tasks.outgoing import OutgoingTask
from agentjam._types import CompletedOutcome, FailedOutcome, TaskOutcome, TaskWatch
from agentjam._utils import spawn


@dataclass
class Group:
    """Invariant: a group holds the keys of its open tasks and the outcomes of its ended ones, and is dropped once none are open."""

    open: set[str] = field(default_factory=set)
    outcomes: list[TaskOutcome] = field(default_factory=list)


async def settle_outcome(
    agent: str, task_id: str, proposal: Awaitable[OutgoingTask]
) -> TaskOutcome:
    try:
        task = await proposal

        return CompletedOutcome(
            task_id=task_id, agent=agent, artifacts=await task.result()
        )
    except Exception as error:
        return FailedOutcome(task_id=task_id, agent=agent, error=error)


class TaskWatches:
    """Follows watched tasks from their proposal on, resolving each on its own, or each group once its last task ends."""

    def __init__(self, resolve: Callable[[list[TaskOutcome]], None]) -> None:
        self._resolve = resolve
        self._groups: dict[str, Group] = {}
        self._watched: set[str] = set()

    def watch(
        self,
        agent: str,
        task_id: str,
        proposal: Awaitable[OutgoingTask],
        watch: TaskWatch,
    ) -> None:
        """Follows the task proposed to `agent` as `task_id`, counting a rejected proposal as a failed task."""
        key = f"{agent}/{task_id}"
        if watch is False or key in self._watched:
            return

        self._watched.add(key)
        outcome = settle_outcome(agent, task_id, proposal)

        if watch is True:
            spawn(self._resolve_alone(key, outcome))
            return

        group = self._groups.setdefault(watch, Group())
        group.open.add(key)
        spawn(self._settle_group(watch, group, key, outcome))

    async def _resolve_alone(self, key: str, outcome: Awaitable[TaskOutcome]) -> None:
        ended = await outcome
        self._watched.discard(key)
        self._resolve([ended])

    async def _settle_group(
        self, name: str, group: Group, key: str, outcome: Awaitable[TaskOutcome]
    ) -> None:
        ended = await outcome
        self._watched.discard(key)
        group.open.discard(key)
        group.outcomes.append(ended)
        if group.open:
            return

        self._groups.pop(name, None)
        self._resolve(group.outcomes)
