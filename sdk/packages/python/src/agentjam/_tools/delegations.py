import contextlib
from weakref import WeakKeyDictionary

from agentjam._tasks.incoming import IncomingTask, current_task
from agentjam._tasks.outgoing import OutgoingTask
from agentjam._utils import spawn

MAX_ENDED = 50


class DelegationScope:
    # Invariant: `_ended` holds the ids in `tasks` whose task has ended, oldest first.
    def __init__(self) -> None:
        self.tasks: dict[str, OutgoingTask] = {}
        self.shown: dict[str, set[str]] = {}
        self._ended: dict[str, None] = {}

    def keep(self, task: OutgoingTask) -> None:
        if task.id in self.tasks:
            return

        self.tasks[task.id] = task
        spawn(self._record_end(task))

    def forget(self, task_id: str) -> None:
        self.tasks.pop(task_id, None)
        self.shown.pop(task_id, None)
        self._ended.pop(task_id, None)

    async def _record_end(self, task: OutgoingTask) -> None:
        with contextlib.suppress(Exception):
            await task.result()

        if task.id not in self.tasks:
            return

        self._ended[task.id] = None
        while len(self._ended) > MAX_ENDED:
            self.forget(next(iter(self._ended)))


class Delegations:
    """The tasks the model delegated without waiting or left waiting on its human.

    They're kept apart for each incoming task they were delegated while working on, so they go once it ends, and capped
    in how many ended ones are kept.
    """

    def __init__(self) -> None:
        self._scopes: WeakKeyDictionary[IncomingTask, DelegationScope] = (
            WeakKeyDictionary()
        )
        self._untasked = DelegationScope()

    def keep(self, task: OutgoingTask) -> None:
        self._get_scope().keep(task)

    def find(self, task_id: str) -> OutgoingTask | None:
        return self._get_scope().tasks.get(task_id)

    def forget(self, task_id: str) -> None:
        self._get_scope().forget(task_id)

    def is_shown(self, task: OutgoingTask) -> bool:
        """Whether the model has shown its human every link the task waits on."""
        shown = self._get_scope().shown.get(task.id, set())

        return all(action.url in shown for action in task.actions)

    def record_shown(self, task: OutgoingTask) -> None:
        self._get_scope().shown[task.id] = {action.url for action in task.actions}

    def _get_scope(self) -> DelegationScope:
        task = current_task()
        if task is None:
            return self._untasked

        return self._scopes.setdefault(task, DelegationScope())
