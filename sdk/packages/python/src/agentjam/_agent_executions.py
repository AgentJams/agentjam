import asyncio
import contextlib
import math
from collections.abc import Awaitable, Callable, Sequence, Set
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, Any

from agentjam._agent_access import AccessBroker
from agentjam._agent_delegations import Delegations
from agentjam._agent_judging import ProposalJudge
from agentjam._agent_options import (
    AttachedReply,
    ForwardSettings,
    OnMessage,
    OnTask,
    OnTaskEnded,
    OnTaskStarted,
    ReplyOutput,
)
from agentjam._agent_support import (
    DEDUPE_WINDOW,
    STEERED,
    UNTASKED_ATTACHMENTS,
    Judgment,
    ReceivedTask,
    VerdictEnvelope,
    await_preparations,
    compute_key,
    is_accepting,
    is_run,
    is_schedule,
    list_own_providers,
    resolve_principal,
)
from agentjam._attachments import AttachmentSource, receive_attachments
from agentjam._connections import (
    ConnectionGrant,
    ConnectionHolder,
    HandingOverSource,
)
from agentjam._downloads import FileReceiver
from agentjam._errors import (
    AgentDeclinedError,
    AgentJamError,
    MessagesNotAcceptedError,
    ReassignedError,
    describe_error,
)
from agentjam._files import UploadSource
from agentjam._idempotency import IdempotencyCache
from agentjam._inputs import ValueProblem
from agentjam._protocol import (
    AttachmentRef,
    CompleteEnvelope,
    DelegatedTask,
    ErrorEnvelope,
    MessageEnvelope,
    ParentRef,
    ProposeEnvelope,
    RecurEnvelope,
    ReplyEnvelope,
    TaskRef,
)
from agentjam._recaps import recap_from_wire
from agentjam._relay.base import Draft
from agentjam._requests import describe_failure
from agentjam._signals import Signal
from agentjam._subscriptions import construct_subscription_id
from agentjam._tasks.incoming import (
    ExecutionLink,
    ParsedInput,
    TaskDetails,
    TaskExecution,
    TaskOutput,
    TaskSender,
    current_execution,
)
from agentjam._tasks.outgoing import TaskHandle
from agentjam._types import (
    Delegate,
    FiredEvent,
    HistoryPage,
    HistoryQuery,
    IncomingMessage,
    Price,
    SkillCard,
    SkillContext,
    SkillHandler,
    TaskRecap,
    TriggerCard,
)
from agentjam._utils import create_id, resolve_value, spawn

if TYPE_CHECKING:
    from agentjam._agent import Agent

Work = Callable[[TaskExecution], Awaitable[TaskOutput]]


def describe_trigger_mismatch(
    recur: RecurEnvelope, triggers: Sequence[TriggerCard]
) -> str | None:
    """Explains why a run's event names no trigger of its skill: it names none of several, or one the skill doesn't
    declare."""
    named = None if recur.event is None else recur.event.trigger
    if named is None:
        if len(triggers) > 1:
            return f'Event "{recur.event_id}" didn\'t name which of the "{recur.skill}" skill\'s triggers fired it'

        return None

    if not triggers or any(trigger.name == named for trigger in triggers):
        return None

    return f'Event "{recur.event_id}" named the "{named}" trigger, which the "{recur.skill}" skill doesn\'t declare'


@dataclass(frozen=True)
class HostLink:
    """What incoming work reaches through the agent hosting it."""

    post: Callable[[Draft], Awaitable[None]]
    construct_sender: Callable[[str, str], TaskSender]
    upload: Callable[[UploadSource, Signal], Awaitable[str]]
    """Uploads a file artifact, raising when the relay can't store files."""
    files: FileReceiver
    upload_attachments: Callable[
        [Sequence[AttachmentSource] | None], Awaitable[list[AttachmentRef] | None]
    ]
    list_history: Callable[[TaskRef, HistoryQuery], Awaitable[HistoryPage]]
    recall: Callable[[TaskRef], Awaitable[TaskRecap]]


class Executions:
    """The tasks and messages an agent receives, which it runs and answers."""

    def __init__(
        self,
        agent: "Agent",
        link: HostLink,
        *,
        judge: ProposalJudge,
        access: AccessBroker,
        delegations: Delegations,
        skills: Sequence[SkillHandler[Any, Any, Any]],
        context: SkillContext[Any],
        on_task: OnTask | None,
        on_task_started: OnTaskStarted | None,
        on_task_ended: OnTaskEnded | None,
        on_message: OnMessage | None,
        forward: ForwardSettings,
    ) -> None:
        self._agent = agent
        self._link = link
        self._judge = judge
        self._access = access
        self._delegations = delegations
        self._performs = {
            skill.name: skill.perform for skill in skills if skill.perform is not None
        }
        self._context = context
        self._on_task = on_task
        self._on_task_started = on_task_started
        self._on_task_ended = on_task_ended
        self._on_message = on_message
        self._forward = forward
        self._incoming: dict[str, TaskExecution] = {}
        self._drains: set[asyncio.Event] = set()
        self._replies = IdempotencyCache[ReplyEnvelope | ErrorEnvelope](DEDUPE_WINDOW)
        self._verdicts = IdempotencyCache[Judgment](DEDUPE_WINDOW)
        self._performed = IdempotencyCache[None](DEDUPE_WINDOW)

    def find(self, requester: str, task_id: str | None) -> TaskExecution | None:
        if task_id is None:
            return None

        return self._incoming.get(compute_key(requester, task_id))

    def find_running(self) -> TaskExecution | None:
        """Finds the task this agent runs in the current context."""
        task = current_execution()
        if task is None:
            return None

        return task if self.find(task.sender, task.id) is task else None

    def find_current(self, requester: str) -> TaskExecution | None:
        """Finds the task `requester` proposed that this agent runs in the current context."""
        task = self.find_running()

        return task if task is not None and task.sender == requester else None

    def find_above(self, task: TaskHandle | None) -> TaskExecution | None:
        """Finds the task a delegated task was delegated as part of."""
        parent = None if task is None else task.parent
        if parent is None or parent.kind != "task":
            return None

        return self.find(parent.requester, parent.id)

    def cancel_held(self, holder: ConnectionHolder, reason: str) -> None:
        if (task := self.find(holder.requester, holder.id)) is not None:
            task.cancel(reason)

    def abandon(self, peer: str, abandoned: Set[str] | None) -> None:
        """Cancels the tasks a disconnected peer proposed, or only those among `abandoned`, leaving runs going."""
        for task in list(self._incoming.values()):
            if task.sender != peer or is_run(task):
                continue

            if abandoned is None or task.id in abandoned:
                task.cancel(f"{peer} disconnected")

    def abandon_all(self, error: AgentJamError) -> None:
        for task in list(self._incoming.values()):
            task.cancel(str(error))

    async def close(self, reason: str) -> None:
        """Fails every running task, except resumable ones, which move to another session of this agent."""
        tasks = list(self._incoming.values())
        for id, task in list(self._incoming.items()):
            if task.resumable:
                # WARNING: forgotten before abandoning, so ending here doesn't release the connections the resuming session uses.
                self._forget(id)
                task.hand_over(AgentJamError(reason))

        await asyncio.gather(
            *(task.fail(AgentJamError(reason)) for task in tasks if not task.resumable),
            return_exceptions=True,
        )

    async def drain(self, deadline: float) -> None:
        """Waits for every running task to finish, for at most `deadline` seconds."""
        if not self._incoming:
            return

        drained = asyncio.Event()
        self._drains.add(drained)

        try:
            with contextlib.suppress(TimeoutError):
                async with asyncio.timeout(None if math.isinf(deadline) else deadline):
                    await drained.wait()
        finally:
            self._drains.discard(drained)

    async def reply(self, envelope: MessageEnvelope) -> None:
        request = compute_key(envelope.sender, envelope.id)
        remembered = self._replies.remember(request, lambda: self._answer(envelope))

        try:
            await self._link.post(await asyncio.shield(remembered.response))
        finally:
            if not remembered.repeated:
                self._replies.release(request)

    async def consider(self, proposal: ProposeEnvelope) -> None:
        """Answers a proposal, then runs the task it accepted, returning once the task ends."""
        id = compute_key(proposal.sender, proposal.id)
        holder = ConnectionHolder(requester=proposal.sender, id=proposal.id)

        async def judge() -> Judgment:
            self._access.hold_events(holder)
            try:
                return await self._judge.judge(proposal)
            except BaseException:
                self._access.drop_events(holder)
                raise

        remembered = self._verdicts.remember(id, judge)
        judgment = await asyncio.shield(remembered.response)

        if remembered.repeated:
            await self._link.post(judgment.verdict)
            if (running := self._incoming.get(id)) is not None:
                await running.wait_settled()

            return

        if not is_accepting(judgment.verdict) or is_schedule(proposal):
            self._verdicts.release(id)

            try:
                await self._post_verdict(holder, judgment.verdict)
            except Exception:
                sources = self._access.list_skill_sources(proposal.skill)
                self._access.release(holder, sources)
                raise

            return

        task = TaskExecution(
            TaskDetails(
                id=proposal.id,
                sender=proposal.sender,
                principal=proposal.principal,
                text=proposal.text,
                skill=proposal.skill,
                input=proposal.input,
                parsed_input=judgment.parsed_input,
                attachments=judgment.attachments,
                previous=(
                    None
                    if proposal.previous is None
                    else recap_from_wire(proposal.previous, self._link.files)
                ),
                price=(
                    None
                    if proposal.prepare
                    else self._find_price(proposal.skill, proposal.sender)
                ),
                card=None
                if proposal.prepare
                else self._find_skill_card(proposal.skill),
                is_self=proposal.sender == self._agent.name,
                held_cents=proposal.held_cents,
                resumable=not proposal.prepare and self._is_resumable(proposal.skill),
                subscribed_trigger=self._find_subscribed_trigger(proposal.skill),
                is_opted_out=proposal.subscribe is False,
                access=self._access.construct_access(proposal.skill, holder),
            ),
            self._construct_link(proposal, holder),
        )

        def clean_up() -> None:
            self._verdicts.forget(id, remembered.response)
            self._access.readiness.forget(holder)
            self._release(id, task, holder)

        self._incoming[id] = task
        self._access.readiness.expect(holder, list_own_providers(judgment.verdict))

        try:
            await self._post_verdict(holder, judgment.verdict)
        except Exception:
            clean_up()
            raise

        async def wait_ready(incoming: TaskExecution) -> None:
            await self._access.readiness.wait(holder, incoming.signal)

        async def prepare_delegates(incoming: TaskExecution) -> TaskOutput:
            await wait_ready(incoming)
            # WARNING: the relay cancels a task's children once it ends, so a preparation outlives the ones below it.
            await await_preparations(judgment.preparations)

            return None

        spawn(
            self._execute(task, clean_up, prepare_delegates)
            if proposal.prepare
            else self._execute_skill(task, clean_up, wait_ready)
        )
        await task.wait_settled()

    async def _post_verdict(
        self, holder: ConnectionHolder, verdict: VerdictEnvelope
    ) -> None:
        """Posts a proposal's verdict, then the connection events held back while it was judged."""
        try:
            await self._link.post(verdict)
        except Exception:
            self._access.drop_events(holder)
            raise

        self._access.release_events(holder)

    async def perform(self, recur: RecurEnvelope) -> None:
        """Runs a run of a schedule this agent executes, once per run however often the relay delivers it.

        A run of a resumable skill that the relay moved here from a departed session of this agent skips that check,
        since its earlier attempt may have run in this process.
        """
        id = compute_key(recur.sender, recur.task_id)
        if recur.resumed:
            await self._run(id, recur)
            return

        remembered = self._performed.remember(id, lambda: self._run(id, recur))
        await asyncio.shield(remembered.response)

    async def resume(self, proposal: ProposeEnvelope) -> None:
        """Runs a task of a resumable skill that the relay moved here from a departed session of this agent.

        It follows the tasks the task delegated there, so their events aren't refused as unknown. A repeat of an
        attempt already running is ignored.
        """
        attempt = proposal.attempt if proposal.attempt is not None else 2
        id = compute_key(proposal.sender, proposal.id)
        holder = ConnectionHolder(requester=proposal.sender, id=proposal.id)
        received = self._receive_task(
            proposal, TaskRef(requester=proposal.sender, task_id=proposal.id)
        )

        parent = ParentRef(kind="task", requester=proposal.sender, id=proposal.id)
        if not self._claim_attempt(id, parent, attempt, proposal.children or []):
            return

        task = TaskExecution(
            TaskDetails(
                id=proposal.id,
                sender=proposal.sender,
                principal=proposal.principal,
                text=proposal.text,
                skill=proposal.skill,
                input=proposal.input,
                parsed_input=received.parsed_input,
                attachments=received.attachments,
                attempt=attempt,
                price=self._find_price(proposal.skill, proposal.sender),
                card=self._find_skill_card(proposal.skill),
                is_self=proposal.sender == self._agent.name,
                held_cents=proposal.held_cents,
                resumable=True,
                subscribed_trigger=self._find_subscribed_trigger(proposal.skill),
                is_opted_out=proposal.subscribe is False,
                access=self._access.construct_access(proposal.skill, holder),
            ),
            self._construct_link(proposal, holder),
        )

        self._incoming[id] = task
        await self._execute_skill(
            task,
            lambda: self._release(id, task, holder),
            self._construct_preparation(received),
        )

    async def _answer(self, envelope: MessageEnvelope) -> ReplyEnvelope | ErrorEnvelope:
        try:
            output = await self._compute_reply(envelope)
            reply = AttachedReply(text=output) if isinstance(output, str) else output
            if envelope.task_id is None and reply.attachments:
                raise AgentJamError(UNTASKED_ATTACHMENTS)

            return ReplyEnvelope(
                id=create_id(),
                to=envelope.sender,
                reply_to=envelope.id,
                text=reply.text,
                attachments=await self._link.upload_attachments(reply.attachments),
            )
        except Exception as error:
            return ErrorEnvelope(
                id=create_id(),
                to=envelope.sender,
                reply_to=envelope.id,
                error=describe_error(error),
                failure=describe_failure(error),
            )

    async def _compute_reply(self, envelope: MessageEnvelope) -> ReplyOutput:
        files = self._link.files
        origin = (
            None
            if envelope.task_id is None
            else TaskRef(
                requester=self._agent.name
                if envelope.task is None
                else envelope.sender,
                task_id=envelope.task_id,
            )
        )
        attachments = receive_attachments(envelope.attachments, files, origin)
        asked = self._find_asked(envelope)

        if asked is not None:
            reply = await asked.send(
                f"{envelope.sender}: {envelope.text}", attachments=attachments
            )

            return AttachedReply(text=reply.text, attachments=reply.attachments)

        if self._on_message is None:
            raise MessagesNotAcceptedError(self._agent.name)

        message = IncomingMessage(
            id=envelope.id,
            sender=envelope.sender,
            to=envelope.to,
            conversation_id=envelope.conversation_id,
            text=envelope.text,
            history=envelope.history,
            task_id=envelope.task_id,
            task=None
            if envelope.task is None
            else recap_from_wire(envelope.task, files),
            steer=envelope.steer is True,
            attachments=attachments,
        )

        steered = self.find(envelope.sender, envelope.task_id)
        if envelope.steer and steered is not None and steered.queue_message(message):
            return STEERED

        try:
            return await resolve_value(self._on_message(message, self._agent))
        except AgentDeclinedError as error:
            return error.reason

    def _find_asked(self, envelope: MessageEnvelope) -> TaskExecution | None:
        """Finds the task to pass a question about a delegated task up to: the one it was delegated as part of."""
        if not self._forward.questions or envelope.task_id is None:
            return None

        return self.find_above(
            self._delegations.find(envelope.sender, envelope.task_id)
        )

    async def _run(self, id: str, recur: RecurEnvelope) -> None:
        attempt = (recur.attempt or 2) if recur.resumed else 1
        received = self._receive_task(
            recur, TaskRef(requester=recur.sender, task_id=recur.task_id)
        )
        event, problem = self._receive_event(recur)

        parent = ParentRef(kind="task", requester=recur.sender, id=recur.task_id)
        if recur.resumed and not self._claim_attempt(
            id, parent, attempt, recur.children or []
        ):
            return

        holder = ConnectionHolder(requester=recur.sender, id=recur.schedule_id)
        task = TaskExecution(
            TaskDetails(
                id=recur.task_id,
                sender=recur.sender,
                principal=recur.principal,
                text=recur.text,
                skill=recur.skill,
                input=recur.input,
                parsed_input=received.parsed_input,
                attachments=received.attachments,
                schedule_id=recur.schedule_id,
                run=recur.run,
                event=event,
                attempt=attempt,
                price=self._find_price(recur.skill, recur.sender),
                card=self._find_skill_card(recur.skill),
                is_self=recur.sender == self._agent.name,
                held_cents=recur.held_cents,
                resumable=self._is_resumable(recur.skill),
                access=self._access.construct_access(recur.skill, holder),
            ),
            self._construct_link(recur, holder),
        )

        def clean_up() -> None:
            if self._incoming.get(id) is not task:
                return

            self._forget(id)
            self._performed.release(id)

        self._incoming[id] = task
        failure = received.failure if received.failure is not None else problem
        await self._execute_skill(
            task,
            clean_up,
            self._construct_preparation(replace(received, failure=failure)),
        )

    def _claim_attempt(
        self, id: str, parent: ParentRef, attempt: int, children: list[DelegatedTask]
    ) -> bool:
        """Claims `attempt` at a task the relay resumed here, abandoning an older attempt still running in this process
        and following the tasks it delegated, so their events aren't refused as unknown.

        Returns False when an attempt at least as recent already runs here, so this one is a repeat to ignore.
        """
        running = self._incoming.get(id)
        if running is not None and running.attempt >= attempt:
            return False

        if running is not None:
            running.abandon(
                ReassignedError(f'Task "{parent.id}" resumed as attempt {attempt}')
            )

        for child in children:
            delegated = self._delegations.track(child.to, child.id, parent=parent)
            spawn(self._delegations.reattach(delegated))

        return True

    def _receive_event(
        self, recur: RecurEnvelope
    ) -> tuple[FiredEvent | None, Exception | None]:
        """Names the trigger whose event started a run, and parses the event's data with that trigger's event schema.
        An event that doesn't name which of the skill's several triggers fired it, or names one the skill doesn't
        declare, fails the run."""
        if recur.event_id is None:
            return None, None

        card = self._find_skill_card(recur.skill)
        triggers = [] if card is None else card.triggers or []
        data = {} if recur.event_data is None else recur.event_data
        event = FiredEvent(id=recur.event_id, summary=recur.summary or "", data=data)
        mismatch = describe_trigger_mismatch(recur, triggers)
        if mismatch is not None:
            return event, AgentJamError(mismatch)

        name = (
            recur.event.trigger
            if recur.event is not None
            else next((trigger.name for trigger in triggers), None)
        )
        event = event.model_copy(update={"name": name})
        try:
            parsed = (
                None
                if name is None
                else self._judge.parse_event(recur.skill, name, data)
            )
        except Exception as error:
            parsed = ValueProblem(describe_error(error))

        if isinstance(parsed, ValueProblem):
            return event, AgentJamError(parsed.problem)

        if parsed is None:
            return event, None

        return event.model_copy(update={"data": parsed.value}), None

    def _receive_task(
        self, envelope: ProposeEnvelope | RecurEnvelope, origin: TaskRef
    ) -> ReceivedTask:
        """Links a task's attachments and parses its input, keeping the first failure for the task's run to raise."""
        failure: Exception | None = None

        try:
            attachments = receive_attachments(
                envelope.attachments, self._link.files, origin
            )
        except Exception as error:
            attachments, failure = [], error

        try:
            parsed = self._judge.parse_input(envelope.skill, envelope.input)
        except Exception as error:
            parsed = ValueProblem(describe_error(error))

        if isinstance(parsed, ValueProblem):
            problem = AgentJamError(parsed.problem)

            return ReceivedTask(
                attachments, None, failure if failure is not None else problem
            )

        parsed_input = None if parsed is None else ParsedInput(parsed.value)

        return ReceivedTask(attachments, parsed_input, failure)

    def _construct_preparation(
        self, received: ReceivedTask
    ) -> Callable[[TaskExecution], Awaitable[None]]:
        async def prepare(_: TaskExecution) -> None:
            if received.failure is not None:
                raise received.failure

        return prepare

    async def _run_task(self, task: TaskExecution) -> TaskOutput:
        perform = None if task.skill is None else self._performs.get(task.skill)
        if perform is not None:
            return await resolve_value(perform(task, self._context))

        if self._on_task is None:
            return None

        return await resolve_value(self._on_task(task, self._agent))

    def _construct_link(
        self, envelope: ProposeEnvelope | RecurEnvelope, holder: ConnectionHolder
    ) -> ExecutionLink:
        """Builds how a task reaches the network, where `holder` holds its connections, which is its schedule for a run."""
        requester = envelope.sender
        task_id = (
            envelope.id if isinstance(envelope, ProposeEnvelope) else envelope.task_id
        )
        parent = ParentRef(kind="task", requester=requester, id=task_id)
        anchor = TaskRef(requester=requester, task_id=task_id)
        grant = ConnectionGrant(
            requester=holder.requester,
            id=holder.id,
            principal=resolve_principal(envelope.principal, requester),
        )

        async def prepare(delegates: list[Delegate]) -> None:
            await self._judge.prepare_each(delegates, parent)

        async def list_history(query: HistoryQuery) -> HistoryPage:
            return await self._link.list_history(anchor, query)

        return ExecutionLink(
            post=self._post_for_task(envelope.skill, holder)
            if isinstance(envelope, ProposeEnvelope)
            else self._link.post,
            send=self._link.construct_sender(requester, task_id),
            upload=self._link.upload,
            prepare=prepare,
            list_history=list_history,
            recall=self._link.recall,
            require_access=self._access.construct_requirer(
                envelope.skill, grant, task_id
            ),
            reconnect=self._access.construct_reconnector(
                envelope.skill, grant, task_id
            ),
        )

    def _post_for_task(
        self, skill: str | None, task: ConnectionHolder
    ) -> Callable[[Draft], Awaitable[None]]:
        """Posts for a one-off task, handing its accounts over to the subscription its completion starts before sending it."""

        async def post(draft: Draft) -> None:
            if not isinstance(draft, CompleteEnvelope) or draft.subscription is None:
                await self._link.post(draft)

                return

            subscription = ConnectionHolder(
                requester=task.requester, id=construct_subscription_id(task.id)
            )
            sources = self._access.list_skill_sources(skill)

            try:
                await asyncio.gather(
                    *(
                        source.hand_over(task, subscription)
                        for source in sources
                        if isinstance(source, HandingOverSource)
                    )
                )
                await self._link.post(draft)
            except Exception:
                self._access.release(subscription, sources)
                raise

        return post

    async def _execute(
        self, task: TaskExecution, clean_up: Callable[[], None], work: Work
    ) -> None:
        try:
            await task.perform(work)
        except ReassignedError:
            pass
        except Exception as error:
            self._agent.report_error(error)
        finally:
            clean_up()

    async def _execute_skill(
        self,
        task: TaskExecution,
        clean_up: Callable[[], None],
        prepare: Callable[[TaskExecution], Awaitable[None]],
    ) -> None:
        """Runs a task with its skill's `perform`, or `on_task` without one, between the task lifecycle hooks, once `prepare` returns."""
        started = False

        async def work(incoming: TaskExecution) -> TaskOutput:
            nonlocal started
            await prepare(incoming)
            started = True
            if self._on_task_started is not None:
                await resolve_value(self._on_task_started(incoming, self._context))

            return await self._run_task(incoming)

        await self._execute(task, clean_up, work)

        if started:
            await self._end_task(task)

    async def _end_task(self, task: TaskExecution) -> None:
        if self._on_task_ended is None:
            return

        try:
            await resolve_value(self._on_task_ended(task, self._context, task.ending))
        except Exception as error:
            self._agent.report_error(error)

    def _release(self, id: str, task: TaskExecution, holder: ConnectionHolder) -> None:
        """Forgets a finished task and releases its connections, unless a resumed attempt replaced it meanwhile."""
        if self._incoming.get(id) is not task:
            return

        self._forget(id)
        self._access.release(holder, self._access.list_skill_sources(task.skill))

    def _forget(self, id: str) -> None:
        self._incoming.pop(id, None)
        if self._incoming:
            return

        for drained in self._drains:
            drained.set()

    def _find_price(self, skill: str | None, requester: str) -> Price | None:
        if requester == self._agent.name:
            return None

        card = self._find_skill_card(skill)

        return None if card is None else card.price

    def _find_skill_card(self, skill: str | None) -> SkillCard | None:
        return next(
            (card for card in self._agent.card.skills if card.name == skill), None
        )

    def _find_subscribed_trigger(self, skill: str | None) -> TriggerCard | None:
        card = self._find_skill_card(skill)
        subscribes = None if card is None else card.subscribes
        if subscribes is None:
            return None

        target = self._find_skill_card(subscribes.skill)
        triggers = [] if target is None else target.triggers or []

        return next(
            (each for each in triggers if each.name == subscribes.trigger), None
        )

    def _is_resumable(self, skill: str | None) -> bool:
        card = self._find_skill_card(skill)

        return card is not None and card.resumable is True
