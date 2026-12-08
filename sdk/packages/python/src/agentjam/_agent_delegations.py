import asyncio
from collections.abc import Awaitable, Callable, Coroutine, Sequence, Set
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from agentjam._agent_support import compute_key, construct_event, is_run, list_actions
from agentjam._artifacts import ArtifactAssembler
from agentjam._errors import FollowUpFailedError, TaskFailedError, TaskRejectedError
from agentjam._protocol import (
    AcceptEnvelope,
    ActionsEnvelope,
    CancelEnvelope,
    CollectDraft,
    CompleteEnvelope,
    ConnectionReadyEnvelope,
    ConnectionRequiredEnvelope,
    ErrorEnvelope,
    FailEnvelope,
    FollowUpEnvelope,
    ParentRef,
    ReattachDraft,
    RecurEnvelope,
    RejectEnvelope,
    Reply,
    RequireEnvelope,
    ScheduleEndEnvelope,
    TaskEnvelope,
)
from agentjam._relay.base import Draft
from agentjam._tasks.incoming import TaskSender
from agentjam._tasks.outgoing import (
    OutgoingTask,
    RunDetails,
    SubscriptionDetails,
    TaskHandle,
    TaskLink,
)
from agentjam._tasks.scheduled import ScheduleHandle, ScheduleLink, SubscriptionHandle
from agentjam._types import ActionRequest, ProposalAction
from agentjam._utils import create_id, spawn

WITHDRAWN = "The proposal is no longer pending"


@dataclass(frozen=True)
class DelegationLink:
    name: str
    post: Callable[[Draft], Awaitable[None]]
    send_about: Callable[[str, str], TaskSender]
    """Builds how a task's handle messages the agent on its other side."""
    hand_run: Callable[[OutgoingTask], Coroutine[Any, Any, None]]
    """Passes a run nothing reads from its `Schedule.runs()` to `on_run`, reporting what it raises."""
    hand_follow_up: Callable[[OutgoingTask], Coroutine[Any, Any, None]]
    """Passes a follow-up nothing reads from its `Schedule.follow_ups()` to `on_follow_up`, reporting what it raises."""
    request_actions: Callable[[ActionRequest], None]
    on_error: Callable[[Exception], None]
    construct_assembler: Callable[[str], ArtifactAssembler]
    """Builds what rebuilds the artifacts of the delegated task with the given id."""


class Delegations:
    """The tasks and schedules this agent delegated, which follow what their executors send back."""

    def __init__(self, link: DelegationLink) -> None:
        self.schedules: dict[str, ScheduleHandle] = {}
        self._outgoing: dict[str, TaskHandle] = {}
        self._scheduling: set[str] = set()
        self._link = link

    def find(self, executor: str, task_id: str) -> TaskHandle | None:
        return self._outgoing.get(compute_key(executor, task_id))

    def find_task(self, task_id: str) -> TaskHandle | None:
        """Finds the delegated task `task_id`, whichever agent runs it."""
        return next(
            (task for task in self._outgoing.values() if task.id == task_id), None
        )

    def track(
        self,
        to: str,
        task_id: str,
        *,
        attempt: str | None = None,
        actions: Sequence[ProposalAction] = (),
        run: RunDetails | None = None,
        parent: ParentRef | None = None,
    ) -> TaskHandle:
        """Follows the task `task_id` delegated to `to`, restarting the existing handle on a new `attempt`."""
        id = compute_key(to, task_id)
        if (existing := self._outgoing.get(id)) is not None:
            if attempt is not None:
                existing.restart(attempt, actions)

            return existing

        def release() -> None:
            self._outgoing.pop(id, None)

        def follow(
            schedule_id: str, details: SubscriptionDetails
        ) -> SubscriptionHandle:
            return self.follow_subscription(to, schedule_id, details)

        handle = TaskHandle(
            task_id,
            to,
            attempt,
            TaskLink(
                post=self._link.post,
                send=self._link.send_about(to, task_id),
                release=release,
                construct_assembler=lambda: self._link.construct_assembler(task_id),
                follow=follow,
            ),
            run=run,
            parent=parent,
            actions=actions,
        )

        self._outgoing[id] = handle

        return handle

    def track_accepted(
        self, verdict: AcceptEnvelope | RequireEnvelope, parent: ParentRef | None = None
    ) -> TaskHandle:
        return self.track(
            verdict.sender,
            verdict.reply_to,
            attempt=verdict.id,
            actions=list_actions(verdict),
            parent=parent,
        )

    def begin_scheduling(self, executor: str, schedule_id: str) -> None:
        self._scheduling.add(compute_key(executor, schedule_id))

    def end_scheduling(self, executor: str, schedule_id: str) -> None:
        self._scheduling.discard(compute_key(executor, schedule_id))

    def follow(
        self,
        to: str,
        schedule_id: str,
        actions: list[ProposalAction],
        parent: ParentRef | None = None,
        *,
        expires_at: datetime | None = None,
    ) -> ScheduleHandle:
        """Follows the accepted schedule `schedule_id` delegated to `to`."""
        link = self._construct_schedule_link(to, schedule_id)
        schedule = ScheduleHandle(
            schedule_id, to, link, actions, parent, expires_at=expires_at
        )
        self.schedules[compute_key(to, schedule_id)] = schedule

        return schedule

    def follow_subscription(
        self, to: str, schedule_id: str, details: SubscriptionDetails
    ) -> SubscriptionHandle:
        """Follows the subscription a delegated task started, handing its runs to `on_run` unless a reader takes them right away."""
        existing = self.schedules.get(compute_key(to, schedule_id))
        if isinstance(existing, SubscriptionHandle):
            return existing

        link = self._construct_schedule_link(to, schedule_id)
        subscription = SubscriptionHandle(schedule_id, to, link, details)
        self.schedules[compute_key(to, schedule_id)] = subscription
        asyncio.get_running_loop().call_soon(subscription.stop_holding)

        return subscription

    def _construct_schedule_link(self, to: str, schedule_id: str) -> ScheduleLink:
        def collect(run: OutgoingTask, handled: Awaitable[None]) -> None:
            self.collect_after(run, schedule_id, handled)

        def hand_run(run: OutgoingTask) -> None:
            self.hand_run(run, schedule_id)

        def release() -> None:
            self.schedules.pop(compute_key(to, schedule_id), None)

        return ScheduleLink(
            post=self._link.post,
            collect=collect,
            hand_run=hand_run,
            hand_follow_up=self.hand_follow_up,
            release=release,
        )

    async def end_schedule(
        self, to: str, schedule_id: str, reason: str | None = None
    ) -> None:
        """Ends the schedule `schedule_id` this agent shares with `to`, through its handle if this process follows it."""
        schedule = self.schedules.get(compute_key(to, schedule_id))
        if schedule is not None:
            await schedule.end(reason)
            return

        await self._link.post(
            ScheduleEndEnvelope(
                id=create_id(), to=to, schedule_id=schedule_id, reason=reason
            )
        )

    async def restart(self, verdict: AcceptEnvelope | RequireEnvelope) -> None:
        """Restarts the task a repeated acceptance answers, or withdraws a proposal nothing awaits anymore."""
        task = self.find(verdict.sender, verdict.reply_to)
        if task is not None:
            await task.restart(verdict.id, list_actions(verdict))
            return

        await self._withdraw(verdict.sender, verdict.reply_to)

    def refuse(self, verdict: ErrorEnvelope | RejectEnvelope) -> None:
        """Fails the task or closes the schedule an executor refused after accepting it."""
        id = compute_key(verdict.sender, verdict.reply_to)
        error = (
            TaskFailedError(verdict.error)
            if isinstance(verdict, ErrorEnvelope)
            else TaskRejectedError(verdict.sender, verdict.reason)
        )

        if (task := self._outgoing.get(id)) is not None:
            task.fail(error)

        if (schedule := self.schedules.get(id)) is not None:
            schedule.close(str(error))

    async def progress(self, envelope: TaskEnvelope) -> TaskHandle | None:
        """Passes an executor's progress to the task's handle, returning it, or cancels a task nothing tracks."""
        task = self.find(envelope.sender, envelope.task_id)
        if task is not None:
            await task.receive(envelope)
            return task

        if isinstance(envelope, CompleteEnvelope | FailEnvelope):
            return None

        await self._link.post(
            CancelEnvelope(
                id=create_id(),
                to=envelope.sender,
                task_id=envelope.task_id,
                reason=f"{self._link.name} is no longer tracking this task",
            )
        )

        return None

    def abandon(self, peer: str, abandoned: Set[str] | None) -> None:
        """Fails the tasks delegated to a disconnected peer, or only those among `abandoned`."""
        for task in list(self._outgoing.values()):
            if task.to == peer and (abandoned is None or task.id in abandoned):
                task.fail(TaskFailedError(f"{peer} disconnected"))

    def close_schedule(self, envelope: ScheduleEndEnvelope) -> None:
        schedule = self.schedules.get(
            compute_key(envelope.sender, envelope.schedule_id)
        )
        if schedule is None:
            return

        schedule.close(
            envelope.reason
            if envelope.reason is not None
            else f"{envelope.sender} ended the schedule"
        )

    def complete(self, envelope: ConnectionReadyEnvelope) -> None:
        """Marks the human's action for the envelope's provider as taken."""
        id = compute_key(envelope.sender, envelope.proposal_id)
        if (task := self._outgoing.get(id)) is not None:
            task.complete(envelope.provider)

        if (schedule := self.schedules.get(id)) is not None:
            schedule.complete(envelope.provider, envelope.origin)

    def require(self, peer: str, verdict: Reply) -> None:
        """Asks the human for the actions an accepted proposal still waits on."""
        if not isinstance(verdict, RequireEnvelope):
            return

        self._link.request_actions(
            ActionRequest(
                peer=peer, proposal_id=verdict.reply_to, actions=verdict.actions
            )
        )

    def require_access(self, envelope: ConnectionRequiredEnvelope) -> None:
        """Asks the human for access a running delegated task or schedule lacks."""
        id = compute_key(envelope.sender, envelope.proposal_id)
        awaiting = self._outgoing.get(id) or self.schedules.get(id)
        action = ProposalAction(
            kind="oauth",
            provider=envelope.provider,
            url=envelope.url,
            reason=envelope.reason,
        )

        if awaiting is None or not awaiting.require_access(action) or awaiting.parent:
            return

        self._link.request_actions(
            ActionRequest(
                peer=envelope.sender, proposal_id=envelope.proposal_id, actions=[action]
            )
        )

    def inherit(self, envelope: ActionsEnvelope) -> None:
        """Takes on the actions a delegated task's own delegates wait on."""
        task = self.find(envelope.sender, envelope.task_id)
        pending = [] if task is None else task.inherit(envelope.actions)
        if (task is not None and task.parent) or not pending:
            return

        self._link.request_actions(
            ActionRequest(
                peer=envelope.sender, proposal_id=envelope.task_id, actions=pending
            )
        )

    def notice(self, executor: str, notice: RecurEnvelope) -> TaskHandle:
        """Follows a run of one of this agent's schedules, which its `Schedule` or `on_run` receives."""
        if (existing := self.find(executor, notice.task_id)) is not None:
            return existing

        schedule = self.schedules.get(compute_key(executor, notice.schedule_id))
        run = self.track(
            executor,
            notice.task_id,
            attempt=notice.id,
            run=RunDetails(notice.schedule_id, construct_event(notice)),
            parent=None if schedule is None else schedule.parent,
        )

        if schedule is not None:
            schedule.add(run)
        else:
            self.hand_run(run, notice.schedule_id)

        return run

    def follow_up(self, notice: FollowUpEnvelope) -> None:
        """Follows a follow-up the relay proposed after a run, which its `Schedule` or `on_follow_up` receives."""
        if notice.error is not None:
            self._link.on_error(
                FollowUpFailedError(
                    notice.sender, notice.schedule_id, notice.run_id, notice.error
                )
            )
            return

        assert notice.task_id is not None, "A follow-up without an error names its task"
        task = self.track(notice.sender, notice.task_id)
        schedule = next(
            (
                schedule
                for schedule in self.schedules.values()
                if schedule.id == notice.schedule_id
            ),
            None,
        )

        if schedule is not None:
            schedule.add_follow_up(task)
        else:
            self.hand_follow_up(task)

    def hand_run(self, run: OutgoingTask, schedule_id: str) -> None:
        """Passes a run to `on_run`, collecting it once it ended and the handler returned."""
        handled = spawn(self._link.hand_run(run))
        self.collect_after(run, schedule_id, handled)

    def hand_follow_up(self, task: OutgoingTask) -> None:
        spawn(self._link.hand_follow_up(task))

    def collect_after(
        self,
        run: OutgoingTask,
        schedule_id: str,
        handled: Awaitable[None] | None = None,
    ) -> None:
        """Tells the relay it may forget a run once it ended and `handled` finished."""
        spawn(self._collect_when_settled(run, schedule_id, handled))

    def list_delegated(self) -> list[TaskHandle]:
        """Lists the delegated tasks that aren't runs, since the relay keeps runs going and replays them on reconnecting."""
        return [task for task in self._outgoing.values() if not is_run(task)]

    def fail_delegated(self, error: Exception) -> None:
        for task in self.list_delegated():
            task.fail(error)

    def reattach_delegated(self) -> None:
        for task in self.list_delegated():
            spawn(self.reattach(task))

    async def reattach(self, task: TaskHandle) -> None:
        """Asks the task's executor to replay what it sent, failing the handle if the request can't be sent."""
        try:
            await self._link.post(
                ReattachDraft(id=create_id(), to=task.to, task_id=task.id)
            )
        except Exception as error:
            task.fail(error)

    async def _withdraw(self, executor: str, proposal_id: str) -> None:
        id = compute_key(executor, proposal_id)
        if id not in self._scheduling:
            await self._link.post(
                CancelEnvelope(
                    id=create_id(), to=executor, task_id=proposal_id, reason=WITHDRAWN
                )
            )
            return

        self._scheduling.discard(id)
        await self._link.post(
            ScheduleEndEnvelope(
                id=create_id(), to=executor, schedule_id=proposal_id, reason=WITHDRAWN
            )
        )

    async def _collect_when_settled(
        self, run: OutgoingTask, schedule_id: str, handled: Awaitable[None] | None
    ) -> None:
        await asyncio.gather(
            run.result(),
            *([] if handled is None else [handled]),
            return_exceptions=True,
        )

        try:
            await self._link.post(
                CollectDraft(
                    id=create_id(), to=run.to, schedule_id=schedule_id, task_id=run.id
                )
            )
        except Exception as error:
            self._link.on_error(error)
