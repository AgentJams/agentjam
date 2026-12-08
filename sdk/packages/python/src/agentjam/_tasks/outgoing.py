import asyncio
from collections.abc import AsyncIterator, Awaitable, Callable, Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import TYPE_CHECKING, Any, Protocol, assert_never, overload

from agentjam._artifacts import ArtifactAssembler
from agentjam._attachments import AttachmentSource
from agentjam._errors import TaskCanceledError, TaskCommittedError, TaskFailedError
from agentjam._protocol import (
    ArtifactEnvelope,
    CancelEnvelope,
    CommitEnvelope,
    CompleteEnvelope,
    CopiedAction,
    FailEnvelope,
    ParentRef,
    SubscriptionRef,
    TaskEnvelope,
    UpdateEnvelope,
)
from agentjam._tasks.incoming import TaskSender, parse_output
from agentjam._tasks.serial import SerialQueue, retrieve
from agentjam._tasks.updates import to_update_event
from agentjam._types import (
    ActionsEvent,
    Artifact,
    ArtifactEvent,
    CommitEvent,
    JsonObject,
    MessageReply,
    OutputT,
    ProposalAction,
    RestartEvent,
    SkillHandler,
    TaskEvent,
    TriggerEvent,
)
from agentjam._utils import create_id

if TYPE_CHECKING:
    from agentjam._tasks.scheduled import Subscription


class OutgoingTask(Protocol):
    """A task delegated to another agent, returned by `propose()`."""

    @property
    def id(self) -> str:
        """The task's unique id, which `rate()` takes."""
        ...

    @property
    def to(self) -> str:
        """The agent executing the task."""
        ...

    @property
    def schedule_id(self) -> str | None:
        """The schedule this task is a run of, if any."""
        ...

    @property
    def event(self) -> TriggerEvent | None:
        """The trigger event that started this run, if it's a run of a trigger schedule."""
        ...

    @property
    def parent(self) -> ParentRef | None:
        """The task this agent proposed this one as part of, or for a preparation, the schedule it prepares, if any."""
        ...

    @property
    def actions(self) -> list[ProposalAction]:
        """What the requester's human must still do, such as connecting an account at a link.

        First what the executor needs before it starts, then what agents it delegated to need to go on, each naming its `origin`.
        """
        ...

    def events(self) -> AsyncIterator[TaskEvent]:
        """Streams the task's events from the start, ending once the task completes.

        Returns:
            An async iterator of every event, in the order the executor produced them.
        Raises:
            TaskFailedError: If the executor fails the task.
            TaskRejectedError: If the executor declines the task after restarting.
            TaskCanceledError: If the task is canceled.
        """
        ...

    async def result(self) -> list[Artifact]:
        """Waits for the task to complete.

        Returns:
            Every artifact since the last restart, in delivery order, keeping only the latest revision of each key.
        Raises:
            TaskFailedError: If the executor fails the task.
            TaskRejectedError: If the executor declines the task after restarting.
            TaskCanceledError: If the task is canceled.
        """
        ...

    @overload
    async def get_output(self) -> JsonObject | None: ...

    @overload
    async def get_output(self, skill: SkillHandler[Any, OutputT]) -> OutputT | None: ...

    async def get_output(
        self, skill: SkillHandler[Any, OutputT] | None = None
    ) -> OutputT | JsonObject | None:
        """Waits for the task to complete and returns the structured output the executor set.

        Args:
            skill: The skill the task called for, whose `output` schema parses the output. Defaults to the raw JSON.
        Returns:
            The output, which matches its skill's `output_schema`, or None if the executor set none.
        Raises:
            TaskFailedError: If the executor fails the task.
            TaskRejectedError: If the executor declines the task after restarting.
            TaskCanceledError: If the task is canceled.
            AgentJamError: If `skill` has no output schema, or its schema refuses the output.
        """
        ...

    async def get_subscription(self) -> "Subscription | None":
        """Waits for the task to complete, then returns the subscription it started when its skill declares `subscribes`.

        It's a trigger schedule whose runs `runs()` or `on_run` receive until it expires or either party ends it.

        Returns:
            The subscription, or None if the task started none, such as after opting out with `subscribe=False`.
        Raises:
            TaskFailedError: If the executor fails the task.
            TaskRejectedError: If the executor declines the task after restarting.
            TaskCanceledError: If the task is canceled.
        """
        ...

    async def cancel(self, reason: str | None = None) -> None:
        """Asks the executor to stop, which charges a `cost_plus` task the cost it reported so far plus its markup.

        Does nothing if the task has already ended.

        Args:
            reason: Why the task is being canceled, shown to the executor.
        Raises:
            TaskCommittedError: If the executor committed to an action it can't undo, or the task has a `flat` price and its executor sent part of its result, so the task keeps running.
        """
        ...

    async def send(
        self,
        text: str,
        *,
        conversation_id: str | None = None,
        attachments: Sequence[AttachmentSource] | None = None,
        steer: bool = False,
        timeout: float | None = None,
        idempotency_key: str | None = None,
    ) -> MessageReply:
        """Sends the executor a message about this task and returns its reply.

        It reaches the session running the task, in a conversation named after the task unless `conversation_id` names
        another. With `steer`, a running task that opened its inbox takes the message as a change instead.

        Args:
            text: The message to send.
            conversation_id: The conversation to continue.
            attachments: Files to attach, at most 10 of up to 5 GiB each and 8 GiB together.
            steer: Whether to pass the message to the work in progress.
            timeout: How long to wait for the reply, in seconds. Defaults to the one passed to `connect()`.
            idempotency_key: Makes retrying safe, since the executor answers a repeat instead of handling it twice.
        Returns:
            The executor's reply, with its files downloaded.
        Raises:
            AgentNotFoundError: If the session running the task is gone.
            TimeoutError: If no reply arrives within the timeout.
        """
        ...


def compute_failure(envelope: FailEnvelope) -> Exception:
    match envelope.code:
        case "action_expired" | "connection_revoked" | None:
            return TaskFailedError(envelope.error, envelope.uncovered)

        case (
            "parent_ended"
            | "owner_canceled"
            | "max_price_reached"
            | "cap_reached"
            | "insufficient_credits"
            | "reload_failed"
        ):
            return TaskCanceledError(envelope.error, envelope.code)

        case _:
            assert_never(envelope.code)


@dataclass(frozen=True)
class SubscriptionDetails:
    """What a subscription starts with: the trigger it runs on and when it expires."""

    skill: str
    trigger: str
    expires_at: datetime


@dataclass(frozen=True)
class TaskLink:
    post: Callable[[CancelEnvelope], Awaitable[None]]
    send: TaskSender
    release: Callable[[], None]
    construct_assembler: Callable[[], ArtifactAssembler]
    follow: Callable[[str, "SubscriptionDetails"], "Subscription"]
    """Follows the subscription the task started, as a handle its runs route to."""


@dataclass(frozen=True)
class RunDetails:
    """What makes a task a run of a schedule."""

    schedule_id: str
    event: TriggerEvent | None


class TaskHandle:
    """A task this agent delegated, which replays the executor's events in order and settles with its result."""

    def __init__(
        self,
        id: str,
        to: str,
        attempt: str | None,
        link: TaskLink,
        *,
        run: RunDetails | None = None,
        parent: ParentRef | None = None,
        actions: Sequence[ProposalAction] = (),
    ) -> None:
        self.id = id
        self.to = to
        self.schedule_id = run.schedule_id if run else None
        self.event = run.event if run else None
        self.parent = parent
        self._attempt = attempt
        self._link = link
        self._required: list[ProposalAction] = []
        self._inherited: list[ProposalAction] = []
        self._log: list[TaskEvent] = []
        self._received: set[str] = set()
        self._artifacts: list[Artifact] = []
        self._output: JsonObject | None = None
        self._subscription: Subscription | None = None
        self._assembler = link.construct_assembler()
        self._changed = asyncio.Event()
        self._queue = SerialQueue()
        self._ended = False
        self._outcome: asyncio.Future[list[Artifact]] = (
            asyncio.get_running_loop().create_future()
        )
        self._store_actions(actions)
        # WARNING: callers may never call result(), so a failed outcome must not be logged as never retrieved.
        self._outcome.add_done_callback(retrieve)

    @property
    def actions(self) -> list[ProposalAction]:
        return [*self._required, *self._inherited]

    async def events(self) -> AsyncIterator[TaskEvent]:
        index = 0

        while index < len(self._log) or not self._ended:
            if index == len(self._log):
                await self._changed.wait()
                continue

            index += 1
            yield self._log[index - 1]

        await asyncio.shield(self._outcome)

    async def result(self) -> list[Artifact]:
        return await asyncio.shield(self._outcome)

    @overload
    async def get_output(self) -> JsonObject | None: ...

    @overload
    async def get_output(self, skill: SkillHandler[Any, OutputT]) -> OutputT | None: ...

    async def get_output(
        self, skill: SkillHandler[Any, OutputT] | None = None
    ) -> OutputT | JsonObject | None:
        await asyncio.shield(self._outcome)
        if skill is None or self._output is None:
            return self._output

        return parse_output(skill, self._output)

    async def get_subscription(self) -> "Subscription | None":
        await asyncio.shield(self._outcome)

        return self._subscription

    async def cancel(self, reason: str | None = None) -> None:
        if self._ended:
            return

        canceled = TaskCanceledError(
            reason if reason is not None else "The task was canceled"
        )

        try:
            await self._link.post(
                CancelEnvelope(
                    id=create_id(), to=self.to, task_id=self.id, reason=reason
                )
            )
        except Exception as error:
            if not isinstance(error, TaskCommittedError):
                self.fail(canceled)

            raise

        self.fail(canceled)

    async def send(
        self,
        text: str,
        *,
        conversation_id: str | None = None,
        attachments: Sequence[AttachmentSource] | None = None,
        steer: bool = False,
        timeout: float | None = None,
        idempotency_key: str | None = None,
    ) -> MessageReply:
        return await self._link.send(
            text,
            conversation_id=conversation_id,
            attachments=attachments,
            steer=steer,
            timeout=timeout,
            idempotency_key=idempotency_key,
        )

    def restart(
        self, attempt: str, actions: Sequence[ProposalAction]
    ) -> asyncio.Task[None]:
        """Queues a restart, which starts over if `attempt`, the id of a `task.accept` or `task.require`, is a new acceptance."""
        return self._queue.enqueue(lambda: self._start_over(attempt, actions))

    def complete(self, provider: str) -> None:
        """Marks the human's action for `provider` as taken."""
        self._required = [
            action for action in self._required if action.provider != provider
        ]

    def require_access(self, action: ProposalAction) -> bool:
        """Waits on an action the executor requires once running, in place of its earlier one for the same provider.

        Returns whether the task is still open.
        """
        if self._ended:
            return False

        self._required = [
            *(kept for kept in self._required if kept.provider != action.provider),
            action,
        ]
        self._emit(ActionsEvent(actions=self.actions))

        return True

    def inherit(self, actions: Sequence[CopiedAction]) -> list[ProposalAction]:
        """Replaces the actions copied from tasks the executor delegated, returning the ones newly pending."""
        known = {action.url for action in self._inherited}
        pending = [
            ProposalAction(
                kind=action.kind,
                provider=action.provider,
                url=action.url,
                origin=action.origin,
                reason=action.reason,
            )
            for action in actions
            if action.status == "pending"
        ]

        fresh = [action for action in pending if action.url not in known]
        if self._ended or (not fresh and len(pending) == len(known)):
            return []

        self._inherited = pending
        self._emit(ActionsEvent(actions=self.actions))

        return fresh

    def fail(self, error: Exception) -> None:
        """Ends the task with an error the executor didn't report through a `task.fail`."""
        if not self._ended:
            self._end(error)

    def receive(self, envelope: TaskEnvelope) -> Awaitable[None]:
        """Queues an envelope, settling once it and everything received before it are handled."""
        if self._ended or envelope.id in self._received:
            return self._queue.wait()

        self._received.add(envelope.id)

        return self._queue.enqueue(lambda: self._handle(envelope))

    async def _start_over(
        self, attempt: str, actions: Sequence[ProposalAction]
    ) -> None:
        if self._ended or attempt == self._attempt:
            return

        reattached = self._attempt is None
        self._attempt = attempt
        self._store_actions(actions)
        if reattached:
            return

        self._artifacts = []
        self._assembler = self._link.construct_assembler()
        self._emit(RestartEvent())

    def _store_actions(self, actions: Sequence[ProposalAction]) -> None:
        """Splits a verdict's actions into the executor's own and the copies of its delegates'."""
        self._required = [action for action in actions if action.origin is None]
        self._inherited = [action for action in actions if action.origin is not None]

    async def _handle(self, envelope: TaskEnvelope) -> None:
        if self._ended:
            return

        match envelope:
            case UpdateEnvelope():
                self._emit(to_update_event(envelope))

            case ArtifactEnvelope():
                await self._assemble(envelope)

            case CommitEnvelope():
                self._emit(CommitEvent())

            case CompleteEnvelope():
                self._output = envelope.output
                self._follow_subscription(envelope.subscription)
                self._end()

            case FailEnvelope():
                self._end(compute_failure(envelope))

            case _:
                assert_never(envelope)

    def _follow_subscription(self, subscription: SubscriptionRef | None) -> None:
        match subscription:
            case SubscriptionRef(
                schedule_id=str(schedule_id),
                skill=str(skill),
                trigger=str(trigger),
                expires_at=str(expires_at),
            ):
                details = SubscriptionDetails(
                    skill, trigger, datetime.fromisoformat(expires_at)
                )
                self._subscription = self._link.follow(schedule_id, details)

    async def _assemble(self, envelope: ArtifactEnvelope) -> None:
        try:
            events = await self._assembler.add(envelope)
        except Exception as error:
            self.fail(error)
            events = []

        if not self._ended:
            for event in events:
                self._emit(event)

    def _emit(self, event: TaskEvent) -> None:
        if isinstance(event, ArtifactEvent):
            self._store_artifact(event.artifact)

        self._log.append(event)
        self._notify()

    def _store_artifact(self, artifact: Artifact) -> None:
        kept = (
            None
            if artifact.key is None
            else next(
                (stored for stored in self._artifacts if stored.key == artifact.key),
                None,
            )
        )

        if kept and (kept.revision or 0) > (artifact.revision or 0):
            return

        self._artifacts = [
            *(stored for stored in self._artifacts if stored is not kept),
            artifact,
        ]

    def _end(self, error: Exception | None = None) -> None:
        self._ended = True
        if error is not None:
            self._outcome.set_exception(error)
        else:
            self._outcome.set_result(self._artifacts)

        self._link.release()
        self._notify()

    def _notify(self) -> None:
        self._changed.set()
        self._changed = asyncio.Event()
