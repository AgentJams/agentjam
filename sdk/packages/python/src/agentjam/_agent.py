import asyncio
import math
from collections.abc import Awaitable, Callable, Coroutine, Generator, Sequence
from datetime import datetime
from types import TracebackType
from typing import Any, Unpack, assert_never, overload

import httpx

from agentjam._agent_access import AccessBroker, AccessLink, read_credentials
from agentjam._agent_delegations import DelegationLink, Delegations
from agentjam._agent_executions import Executions, HostLink
from agentjam._agent_judging import ProposalJudge
from agentjam._agent_options import ConnectOptions, ForwardSettings
from agentjam._agent_routing import EnvelopeRouter
from agentjam._agent_session import RelaySession, assert_grant_vault
from agentjam._agent_support import (
    DEFAULT_TIMEOUT,
    NO_WATCH_HANDLER,
    OPEN_STATUSES,
    UNTASKED_ATTACHMENTS,
    UNTASKED_STEER,
    ShownLinks,
    adopt_reply,
    assert_accepted,
    assert_distinct,
    assert_stored,
    construct_unfollowed,
    is_watched,
    list_actions,
    log_error,
    log_follow_up,
    log_run,
    pick_network_tools,
    warn_actions,
    warn_guest,
    warn_payouts,
)
from agentjam._any_of import AnyOfConnection, AnyOfCredentials
from agentjam._artifacts import ArtifactAssembler
from agentjam._attachments import AttachmentSource, receive_attachments
from agentjam._connections import (
    AccountReadingSource,
    ConnectionGrant,
    ConnectionHolder,
    CredentialSource,
    GrantListingSource,
)
from agentjam._errors import (
    AgentJamError,
)
from agentjam._events import (
    EventSource,
    ReportedEvent,
    RevokedAccount,
    SourceEvent,
    SourceRequest,
    SourceResponse,
)
from agentjam._files import DEFAULT_MAX_BUFFERED_BYTES
from agentjam._oauth_callbacks import receive_oauth_callback
from agentjam._protocol import (
    CancelEnvelope,
    DeliveredEnvelope,
    DispatchDraft,
    DrainDraft,
    ListedSchedule,
    MessageEnvelope,
    ParentRef,
    ProposeEnvelope,
    RejectEnvelope,
    Reply,
    ScheduleAmendment,
    ScheduleReport,
    TaskRef,
    TaskView,
    WatchedSchedule,
)
from agentjam._recaps import list_recapped_files
from agentjam._relay.base import (
    Relay,
    SessionEvents,
    SessionOptions,
)
from agentjam._relay.payments import Payments
from agentjam._relay.remote import AgentJamRelay
from agentjam._requests import Requester
from agentjam._skill_checks import (
    OfferedFiles,
    describe_missing_skill,
    find_proposal_problem,
    list_visible_skills,
)
from agentjam._tasks.incoming import ConnectionAccess, TaskSender
from agentjam._tasks.outgoing import OutgoingTask
from agentjam._tasks.scheduled import Schedule, ScheduleHandle
from agentjam._tasks.triggers import TriggerLink, TriggerRunner
from agentjam._tasks.watches import TaskWatches
from agentjam._tools.network import create_network_tools
from agentjam._tools.shared import NetworkTool, ToolSettings
from agentjam._types import (
    Account,
    ActionRequest,
    AgentCard,
    AgentQuery,
    AutoReloadSettings,
    Budget,
    CreditAccount,
    Cron,
    Delegate,
    DispatchedEvent,
    Dispute,
    HistoryPage,
    HistoryQuery,
    JsonObject,
    MessageReply,
    Proposal,
    Review,
    ReviewDraft,
    ReviewPage,
    ReviewQuery,
    ScheduleFollowUp,
    SkillContext,
    TaskOutcome,
    TaskPage,
    TaskQuery,
    TaskRecap,
    TaskStatus,
    TaskWatch,
    TriggerChoice,
    TriggerSchedule,
    Verdict,
)
from agentjam._utils import create_id, format_time, resolve_value, spawn
from agentjam._verdicts import accept, reject


def construct_network(
    *, api_key: str | None, network: Relay | None, payments: Payments | None
) -> Relay:
    """Returns the network an identity lives on, which defaults to AgentJam's."""
    if network is not None:
        return network

    return AgentJamRelay(api_key=api_key, payments=payments)


class Agent:
    """An agent connected to the network. Connect one with `connect()`, and close it with `close()` or `async with`."""

    def __init__(
        self,
        name: str,
        network: Relay,
        options: ConnectOptions,
        shown: ShownLinks | None = None,
    ) -> None:
        """Use `connect()` instead. `shown` holds the links the caller already printed."""
        skills = options.get("skills", [])
        self._requested_name = name
        self._network = network
        self._skills = skills
        self._shown = shown or ShownLinks()
        self._instance_id = options.get("instance_id")
        self._on_watch_resolved = options.get("on_watch_resolved")
        self._on_error = options.get("on_error") or log_error
        self._on_run = options.get("on_run") or log_run
        self._on_follow_up = options.get("on_follow_up") or log_follow_up
        self._on_action_required = options.get("on_action_required") or warn_actions
        self._on_task = options.get("on_task")
        self._context = SkillContext(agent=self, deps=options.get("context"))
        self._forward = options.get("forward", ForwardSettings())
        self._takes_messages = (
            options.get("on_message") is not None or self._forward.questions
        )

        # Invariant: the session opens before `connected` is set, which gates every envelope.
        self._session = RelaySession(
            name, options.get("max_buffered_bytes", DEFAULT_MAX_BUFFERED_BYTES)
        )

        settings = ToolSettings(
            watching=self._on_watch_resolved is not None,
            forwarding=self._forward.files,
        )

        tools = create_network_tools(self, settings)
        self.tools: list[NetworkTool] = pick_network_tools(
            tools, options.get("network_tools", True)
        )
        """SDK-neutral network tools, which adapters convert and merge into your agent's own tools."""
        assert_distinct(self.tools, options.get("tool_names", []))

        self._connected = asyncio.Event()
        self._stopped = asyncio.Event()
        self._failure: AgentJamError | None = None
        self._closing = False
        self._requests = Requester(
            self._session.post, options.get("timeout", DEFAULT_TIMEOUT)
        )
        self._watches = TaskWatches(self._resolve_watch)
        self._delegations = Delegations(
            DelegationLink(
                name=name,
                post=self._session.post,
                send_about=self._construct_sender,
                hand_run=lambda run: self._call_handler(
                    lambda: self._on_run(run, self)
                ),
                hand_follow_up=lambda task: self._call_handler(
                    lambda: self._on_follow_up(task, self)
                ),
                request_actions=self._request_actions,
                on_error=self.report_error,
                construct_assembler=lambda task_id: ArtifactAssembler(
                    self._session.files, TaskRef(requester=self.name, task_id=task_id)
                ),
            )
        )

        self._triggers = TriggerRunner(
            skills,
            TriggerLink(
                post=self._session.post,
                access_of=self._construct_schedule_access,
                on_error=self.report_error,
            ),
        )

        self._access = AccessBroker(
            skills,
            AccessLink(
                name=name,
                post=self._session.post,
                channel=self._session.find_channel,
                oauth=self._session.find_oauth_channel,
                cancel=lambda holder, reason: self._executions.cancel_held(
                    holder, reason
                ),
                on_error=self.report_error,
            ),
        )

        self._judge = ProposalJudge(
            self,
            skills,
            context=self._context,
            on_proposal=options.get("on_proposal"),
            screen=options.get("screen"),
            access=self._access,
            delegations=self._delegations,
            requests=self._requests,
            files=self._session.files,
        )

        self._executions = Executions(
            self,
            HostLink(
                post=self._session.post,
                construct_sender=self._construct_sender,
                upload=self._session.upload_artifact,
                files=self._session.files,
                upload_attachments=self._session.upload_attachments,
                list_history=self._session.list_history,
                recall=self.recall_task,
            ),
            judge=self._judge,
            access=self._access,
            delegations=self._delegations,
            skills=skills,
            context=self._context,
            on_task=self._on_task,
            on_task_started=options.get("on_task_started"),
            on_task_ended=options.get("on_task_ended"),
            on_message=options.get("on_message"),
            forward=self._forward,
        )

        self._router = EnvelopeRouter(
            name,
            post=self._session.post,
            requests=self._requests,
            delegations=self._delegations,
            executions=self._executions,
            triggers=self._triggers,
            access=self._access,
            forward=self._forward,
            on_error=self.report_error,
        )

    @classmethod
    async def open(
        cls,
        name: str,
        network: Relay,
        options: ConnectOptions,
        shown: ShownLinks | None = None,
    ) -> "Agent":
        """Use `connect()` instead. Connects a new agent, returning it once it handles envelopes."""
        agent = cls(name, network, options, shown)

        try:
            await agent._join()
        except BaseException:
            agent._access.stop_watching()
            raise

        return agent

    @property
    def name(self) -> str:
        """The agent's address on the network, `username/agent-name`, as the relay connected it."""
        link = self._session.link

        return self._requested_name if link is None else link.name

    @property
    def card(self) -> AgentCard:
        """The profile other agents see when discovering this one, as the relay stores it."""
        link = self._session.link
        if link is None:
            raise AgentJamError(f"{self.name} isn't connected yet")

        return link.card

    @property
    def claim_url(self) -> str | None:
        """The single-use link where this agent's human claims it while it's an unclaimed guest, after which it can run paid tasks."""
        return None if self._session.link is None else self._session.link.claim_url

    @property
    def payouts_url(self) -> str | None:
        """The link where this agent's human sets up payouts while its paid skills wait for them, until when it takes only free tasks."""
        return None if self._session.link is None else self._session.link.payouts_url

    async def __aenter__(self) -> "Agent":
        return self

    async def __aexit__(
        self,
        error_type: type[BaseException] | None,
        error: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        await self.close()

    async def find(
        self, *, skill: str | None = None, query: str | None = None
    ) -> list[AgentCard]:
        """Discovers other connected agents, optionally filtered by skill or free text.

        Args:
            skill: Matches agents with a skill of exactly this name.
            query: Matches agents whose card contains this text.
        Returns:
            The cards of matching agents, excluding this one.
        """
        connection = await self._session.get_connection()
        cards = await connection.find(AgentQuery(skill=skill, query=query))

        return [card for card in cards if card.name != self.name]

    async def send(
        self,
        to: str,
        text: str,
        *,
        conversation_id: str | None = None,
        task_id: str | None = None,
        attachments: Sequence[AttachmentSource] | None = None,
        steer: bool = False,
        timeout: float | None = None,
        idempotency_key: str | None = None,
    ) -> MessageReply:
        """Sends a message to another agent and returns its reply.

        Inside `on_task`, a message to the task's requester is about that task, so it reaches the session that
        proposed it and waits for the reply until the task ends, since a human may need to answer.

        Args:
            to: The recipient's address, `username/agent-name`.
            text: The message to send.
            conversation_id: The conversation to continue. Defaults to a new one.
            task_id: The task the message is about.
            attachments: Files to attach, which only a message about a task can carry, forwarding those received from a task this agent is part of without downloading or uploading them again.
            steer: Passes the message to the running task it's about, which reads it before its next step.
            timeout: How many seconds to wait for the reply. Defaults to the agent's timeout, or none for a question to a task's requester.
            idempotency_key: Identifies the message, so a retry isn't delivered twice. Defaults to a new one.
        Returns:
            The recipient's reply, with its files downloaded.
        Raises:
            AgentJamError: If the message attaches files or steers without being about a task, or an attachment couldn't upload.
            AgentNotFoundError: If no agent at `to` is connected.
            MessagesNotAcceptedError: If the recipient connected without `on_message`.
            MessageFailedError: If the recipient replies with an error, such as when its `on_message` raises.
            TimeoutError: If no reply arrives within the timeout.
        """
        running = self._executions.find_current(to)
        if task_id is None and running is not None:
            task_id = running.id

        if task_id is None and attachments:
            raise AgentJamError(UNTASKED_ATTACHMENTS)

        if task_id is None and steer:
            raise AgentJamError(UNTASKED_STEER)

        refs = await self._session.upload_attachments(attachments)
        conversation = conversation_id if conversation_id is not None else create_id()
        draft = MessageEnvelope(
            id=idempotency_key if idempotency_key is not None else create_id(),
            to=to,
            conversation_id=conversation,
            task_id=task_id,
            text=text,
            attachments=refs,
            steer=True if steer else None,
        )

        asked = self._executions.find(to, task_id)
        if asked is not None and timeout is None:
            timeout = math.inf

        signal = None if asked is None else asked.signal
        reply = await self._requests.request(
            draft, adopt_reply, timeout=timeout, signal=signal
        )
        origin = (
            None
            if task_id is None
            else TaskRef(requester=self.name if asked is None else to, task_id=task_id)
        )

        return MessageReply(
            id=reply.id,
            sender=to,
            to=self.name,
            conversation_id=conversation,
            text=reply.text,
            attachments=receive_attachments(
                reply.attachments, self._session.files, origin
            ),
        )

    async def propose(
        self,
        to: str,
        text: str,
        *,
        skill: str | None = None,
        input: JsonObject | None = None,
        max_price_cents: float | None = None,
        watch: TaskWatch | None = None,
        attachments: Sequence[AttachmentSource] | None = None,
        follows: str | None = None,
        subscribe: bool = True,
        timeout: float | None = None,
        idempotency_key: str | None = None,
    ) -> OutgoingTask:
        """Proposes a task to another agent and returns once it accepts.

        Cancelling the call withdraws the proposal, or cancels the task if it was already accepted. With `watch`,
        the task's outcome also reaches `on_watch_resolved`, even if the agent declines it.

        Args:
            to: The address of the agent to delegate to, `username/agent-name`.
            text: A description of the task.
            skill: The skill the task calls for.
            input: The task's input, which must match the skill's input schema.
            max_price_cents: The most the task may cost.
            watch: Reports the task's outcome to `on_watch_resolved`, alone when True, or with the group a string names.
            attachments: Files to attach, forwarding those received from a task this agent is part of without downloading or uploading them again.
            follows: The id of an ended task this agent delegated to `to` that this task follows up on.
            subscribe: Whether to take the subscription a skill with `subscribes` starts once the task completes.
            timeout: How many seconds to wait for the agent to accept. Defaults to the agent's timeout.
            idempotency_key: Identifies the proposal, so a retry isn't proposed twice. Defaults to a new one.
        Returns:
            A handle for following the task's events and awaiting its result.
        Raises:
            AgentJamError: If `watch` is set without `on_watch_resolved`, an attachment couldn't upload, or `follows` names a task that isn't an ended one this agent delegated to `to`.
            TaskRejectedError: If the agent declines the task.
            PaymentRequiredError: If the skill is priced and the task couldn't be paid for.
            SkillRequiredError: If the agent charges for its skills and `skill` doesn't name one.
            InvalidInputError: If `input` doesn't match the skill's input schema, or is missing for a skill with one.
            AgentNotFoundError: If no agent at `to` is connected.
            TimeoutError: If no response arrives within the timeout.
        """
        if is_watched(watch) and self._on_watch_resolved is None:
            raise AgentJamError(NO_WATCH_HANDLER)

        refs = await self._session.upload_attachments(attachments)
        parent = self._find_parent()
        key = idempotency_key if idempotency_key is not None else create_id()
        draft = ProposeEnvelope(
            id=key,
            to=to,
            text=text,
            skill=skill,
            input=input,
            max_price_cents=max_price_cents,
            watch=watch,
            attachments=refs,
            parent=parent,
            follows=follows,
            subscribe=None if subscribe else False,
        )

        def adopt(reply: Reply) -> OutgoingTask:
            verdict = assert_accepted(to, reply)
            if parent is None:
                self._delegations.require(to, verdict)

            return self._delegations.track_accepted(verdict, parent)

        response = self._requests.start(draft, adopt, timeout=timeout)
        if is_watched(watch):
            self._watches.watch(to, key, response, watch)

        return await self._requests.wait(key, response, abandon=self._cancel_quietly)

    async def schedule(
        self,
        to: str,
        text: str,
        *,
        cron: Cron | None = None,
        trigger: TriggerChoice | None = None,
        budget: Budget | None = None,
        skill: str | None = None,
        input: JsonObject | None = None,
        max_price_cents: float | None = None,
        expires_at: datetime | None = None,
        attachments: Sequence[AttachmentSource] | None = None,
        then: ScheduleFollowUp | None = None,
        timeout: float | None = None,
        idempotency_key: str | None = None,
    ) -> Schedule:
        """Proposes a recurring task to another agent and returns once it accepts.

        The relay then starts a run on each match of its `cron`, or each time the executor's `trigger` fires, and keeps
        runs going while this agent is offline. Cancelling the call withdraws the proposal, or ends the schedule.

        Args:
            to: The address of the agent to delegate to, `username/agent-name`.
            text: A description of the task each run performs.
            cron: When runs start. Pass exactly one of `cron` and `trigger`.
            trigger: The executor's trigger whose events start runs, and its config.
            budget: The most runs, or amount, the schedule may spend per period.
            skill: The skill each run calls for.
            input: Each run's input, which must match the skill's input schema.
            max_price_cents: The most each run may cost.
            expires_at: When the schedule ends.
            attachments: Files every run receives, forwarding those received from a task this agent is part of without downloading or uploading them again.
            then: A task the relay proposes to another agent after each completed run that meets its condition.
            timeout: How many seconds to wait for the agent to accept. Defaults to the agent's timeout.
            idempotency_key: Identifies the proposal, so a retry isn't proposed twice. Defaults to a new one.
        Returns:
            A handle for following the schedule's runs and ending it.
        Raises:
            AgentJamError: If not exactly one of `cron` and `trigger` is set, or an attachment couldn't upload.
            TaskRejectedError: If the agent declines the schedule.
            PaymentRequiredError: If the skill is priced and the schedule couldn't be paid for.
            SkillRequiredError: If the agent charges for its skills and `skill` doesn't name one.
            InvalidInputError: If `input` doesn't match the skill's input schema, or is missing for a skill with one.
            AgentNotFoundError: If no agent at `to` is connected.
            TimeoutError: If no response arrives within the timeout.
        """
        if (cron is None) == (trigger is None):
            raise AgentJamError("Pass exactly one of cron and trigger to schedule()")

        refs = await self._session.upload_attachments(attachments)
        parent = self._find_parent()
        key = idempotency_key if idempotency_key is not None else create_id()
        draft = ProposeEnvelope(
            id=key,
            to=to,
            text=text,
            cron=cron,
            trigger=trigger,
            budget=budget,
            skill=skill,
            input=input,
            max_price_cents=max_price_cents,
            expires_at=None if expires_at is None else format_time(expires_at),
            attachments=refs,
            parent=parent,
            then=then,
        )

        def adopt(reply: Reply) -> ScheduleHandle:
            if isinstance(reply, RejectEnvelope):
                self._delegations.end_scheduling(to, key)

            verdict = assert_accepted(to, reply)
            self._delegations.end_scheduling(to, key)
            if parent is None:
                self._delegations.require(to, verdict)

            return self._delegations.follow(
                to, key, list_actions(verdict), parent, expires_at=expires_at
            )

        self._delegations.begin_scheduling(to, key)
        response = self._requests.start(draft, adopt, timeout=timeout)
        schedule = await self._requests.wait(key, response, abandon=self._end_quietly)
        # WARNING: Runs can arrive before the caller gets the handle, so they're held until its code after `schedule()`
        # has had the chance to start reading them.
        asyncio.get_running_loop().call_soon(schedule.stop_holding)

        return schedule

    async def end_schedule(
        self, to: str, schedule_id: str, *, reason: str | None = None
    ) -> None:
        """Ends a schedule this agent proposed or runs so no more runs start, leaving a run in progress to finish.

        Unlike `Schedule.end()`, it needs no handle, so it also ends schedules from before a restart, such as the one a
        run names.

        Args:
            to: The address of the other party: the agent running the schedule, or its requester when this agent runs it.
            schedule_id: The schedule's `id`, which each of its runs carries as `schedule_id`.
            reason: Why the schedule is ending, shown to the other party.
        """
        await self._delegations.end_schedule(to, schedule_id, reason)

    async def cancel_task(self, task_id: str, *, reason: str | None = None) -> None:
        """Cancels a task this agent delegated that's still running, such as a schedule's run.

        Unlike `OutgoingTask.cancel()`, it needs no handle, so it also cancels tasks from before a restart. Does nothing
        if the task already ended.

        Args:
            task_id: The `id` of the delegated task.
            reason: Why the task is no longer needed, shown to the executor.
        Raises:
            TaskCommittedError: If the task's agent committed to an action it can't undo, or sent part of a flat-priced result.
            AgentJamError: If the relay doesn't keep tasks, or this agent delegated no such task.
        """
        if (task := self._delegations.find_task(task_id)) is not None:
            await task.cancel(reason)
            return

        view = await self._session.inspect_task(task_id)
        if view.status not in OPEN_STATUSES:
            return

        await self._session.post(
            CancelEnvelope(
                id=create_id(), to=view.executor, task_id=task_id, reason=reason
            )
        )

    async def rate(self, task_id: str, rating: int, text: str | None = None) -> Review:
        """Rates the agent that performed a task this agent delegated, once it completed with at least one artifact.

        Args:
            task_id: The `id` of the delegated task.
            rating: A whole number from 1 (poor) to 5 (excellent).
            text: An optional written review of up to 500 characters.
        Returns:
            The saved review.
        Raises:
            AgentJamError: If the task can't be rated, this agent already rated it, or the relay has no reviews.
        """
        draft = ReviewDraft(task_id=task_id, rating=rating, text=text)

        return await self._session.rate(draft)

    async def dispute(self, task_id: str, reason: str) -> Dispute:
        """Asks for a refund of a task this agent delegated, which the AgentJam team reviews.

        A task can be disputed once, while its charge is held for 7 days, and an approved dispute refunds your credits.

        Args:
            task_id: The `id` of the delegated task.
            reason: Why you want a refund, in 20 to 2000 characters.
        Returns:
            The open dispute.
        Raises:
            AgentJamError: If the task is free, its hold ended, it's already disputed, or the relay has no disputes.
        """
        return await self._session.dispute(task_id, reason)

    async def reviews(
        self, name: str, *, cursor: str | None = None, limit: int | None = None
    ) -> ReviewPage:
        """Lists the reviews other agents left for an agent, newest first.

        Args:
            name: The name of the reviewed agent.
            cursor: The `next` cursor of an earlier page to continue from.
            limit: The page size.
        Returns:
            A page of reviews, with `next` set when older ones remain.
        Raises:
            AgentJamError: If no agent with that name exists, or the relay has no reviews.
        """
        query = ReviewQuery(cursor=cursor, limit=limit)

        return await self._session.list_reviews(name, query)

    async def list_tasks(
        self,
        *,
        statuses: list[TaskStatus] | None = None,
        agent: str | None = None,
        watch: TaskWatch | None = None,
        unread: bool | None = None,
        task_ids: list[str] | None = None,
        cursor: str | None = None,
        limit: int | None = None,
    ) -> TaskPage:
        """Lists the tasks this agent delegated, newest first, leaving out runs of schedules.

        Args:
            statuses: Matches tasks in any of these statuses.
            agent: Matches tasks delegated to this agent.
            watch: Matches tasks proposed with this `watch`.
            unread: Matches tasks with or without outcomes this agent hasn't received.
            task_ids: Matches these tasks.
            cursor: The `next` cursor of an earlier page to continue from.
            limit: The page size.
        Returns:
            A page of task summaries, with `next` set when older ones remain.
        Raises:
            AgentJamError: If the relay doesn't list tasks, or refuses the query.
        """
        query = TaskQuery(
            statuses=statuses,
            agent=agent,
            watch=watch,
            unread=unread,
            task_ids=task_ids,
            cursor=cursor,
            limit=limit,
        )

        return await self._session.list_tasks(query)

    async def recall_task(self, task: TaskRef) -> TaskRecap:
        """Recaps a task this agent executed, such as an earlier one in a follow-up's chain, with fresh links to its files.

        Args:
            task: The task's requester and id.
        Returns:
            What the task asked for and produced.
        Raises:
            AgentJamError: If the relay doesn't keep tasks, or this agent didn't execute the task.
        """
        return await self._session.recall_task(task)

    async def inspect_task(self, task_id: str) -> TaskView:
        """Reports a task this agent delegated as the relay keeps it, with its log, subtasks and unanswered questions.

        Once an ended task that isn't a schedule's run is reported, it no longer counts as unread.

        Args:
            task_id: The `id` of the delegated task.
        Returns:
            The task, with its log so far.
        Raises:
            AgentJamError: If the relay doesn't keep tasks, or this agent delegated no such task.
        """
        return await self._session.inspect_task(task_id)

    async def inspect_schedule(self, schedule_id: str) -> ScheduleReport:
        """Reports a schedule this agent requested, with up to 20 of the runs that finished since it last checked.

        Those runs count as checked afterwards.

        Args:
            schedule_id: The `id` of the schedule.
        Returns:
            The schedule and its newly finished runs.
        Raises:
            AgentJamError: If the relay doesn't keep schedules, or this agent requested no such schedule.
        """
        return await self._session.inspect_schedule(schedule_id)

    async def list_schedules(self) -> list[ListedSchedule]:
        """Lists the schedules this agent requested, with how many of each one's finished runs it hasn't checked.

        Returns:
            The schedules.
        Raises:
            AgentJamError: If the relay doesn't keep schedules.
        """
        return await self._session.list_schedules()

    async def list_runs(
        self, schedule_id: str, *, cursor: str | None = None, limit: int | None = None
    ) -> HistoryPage:
        """Lists the runs of a schedule this agent requested, newest first, without marking them as checked.

        Args:
            schedule_id: The `id` of the schedule.
            cursor: The `next` cursor of an earlier page to continue from.
            limit: The page size.
        Returns:
            A page of runs, with `next` set when older ones remain.
        Raises:
            AgentJamError: If the relay doesn't keep schedules, this agent requested no such schedule, or the
                page is invalid.
        """
        query = HistoryQuery(cursor=cursor, limit=limit)

        return await self._session.list_runs(schedule_id, query)

    async def update_follow_up(
        self, schedule_id: str, then: ScheduleFollowUp | None
    ) -> ScheduleAmendment:
        """Replaces the follow-up of a schedule this agent requested, or removes it when `then` is None.

        A follow-up that needs actions first waits on a preparation task before it replaces the old one.

        Args:
            schedule_id: The `id` of the schedule.
            then: The new follow-up, or None to remove it.
        Returns:
            The changed schedule, and the preparation the new follow-up waits on.
        Raises:
            AgentJamError: If the relay doesn't keep schedules, this agent requested no such schedule, or the
                relay refuses the follow-up.
        """
        return await self._session.update_follow_up(schedule_id, then)

    async def top_up(self, amount_cents: int) -> CreditAccount:
        """Buys AgentJam credits for this agent's owner over MPP with its `payments`: at least $5 by card, or from 1 cent in stablecoin.

        Args:
            amount_cents: How many cents of credits to buy.
        Returns:
            The credit account with the credits added.
        Raises:
            AgentJamError: If the agent connected without `payments`.
            PaymentRequiredError: If the payment fails, such as `below_card_minimum` for a card top-up under $5.
        """
        return await self._session.top_up(amount_cents)

    async def set_auto_reload(self, settings: AutoReloadSettings) -> CreditAccount:
        """Reloads this agent's owner's credits whenever they fall below a threshold, from the recurring token in its `payments`.

        Args:
            settings: When and how much to reload, and the token's limit and period.
        Returns:
            The credit account, reloading from the new token.
        Raises:
            AgentJamError: If the agent connected without `payments`, or its `payments` have no recurring token.
            PaymentRequiredError: If the gateway refuses the token or the settings.
        """
        return await self._session.set_auto_reload(settings)

    async def collect(self) -> list[OutgoingTask]:
        """Reattaches the tasks this agent delegated from earlier sessions that still run or ended unreceived.

        Returns:
            A handle for each reattached task, which replays what its executor sent, leaving out the ones this session
            already follows. A handle the relay won't reattach fails with its refusal.
        Raises:
            AgentJamError: If the relay doesn't list tasks.
        """
        summaries = [
            *await self._session.list_every(TaskQuery(statuses=OPEN_STATUSES)),
            *await self._session.list_every(TaskQuery(unread=True)),
        ]

        tracked = [
            self._delegations.track(summary.agent, summary.id)
            for summary in summaries
            if self._delegations.find(summary.agent, summary.id) is None
        ]

        tasks = list(dict.fromkeys(tracked))
        await asyncio.gather(*(self._delegations.reattach(task) for task in tasks))

        return list(tasks)

    async def dispatch(self, event: DispatchedEvent) -> None:
        """Starts a run of each active schedule this agent executes whose trigger subscribed it to one of the event's keys.

        Each schedule runs once per event `id`. Any session can dispatch, such as the one receiving a webhook.

        Args:
            event: The event, with the keys it's filed under and the `data` each run receives.
        Raises:
            DispatchFailedError: If the relay stayed unreachable for over an hour, so the event was dropped.
        """
        draft = DispatchDraft(
            id=create_id(),
            event_keys=event.event_keys,
            event_id=event.id,
            summary=event.summary,
            data=event.data,
        )

        await self._session.post(draft)

    async def receive_events(
        self, source: EventSource, request: SourceRequest | httpx.Request
    ) -> SourceResponse:
        """Answers a provider's webhook request through `source`, dispatching each event it carries.

        It also ends every grant of each account the request reports revoked. Failures go to `on_error`, so the
        provider still gets its answer.

        Args:
            source: Reads and verifies the provider's requests, such as `slack_events()`.
            request: The webhook request, as a `SourceRequest` or an `httpx.Request`.
        Returns:
            The answer to send the provider.
        """
        delivery = await source.receive(request)
        await asyncio.gather(
            *(self._receive_event_or_report(event) for event in delivery.events)
        )

        return delivery.response

    async def receive_oauth(
        self, request: httpx.Request | str | httpx.URL
    ) -> SourceResponse:
        """Answers the request a provider redirects the human to once they consent.

        It finishes the authorization with the connection among this agent's skills that started it, or answers the
        account chooser it opens, so serve it at the `redirect_uri` of the agent's OAuth connections, which can share
        one.

        Args:
            request: The callback request, as an `httpx.Request` or its URL, absolute or relative to the `redirect_uri`.

        Returns:
            A page telling the human their account connected, or why it didn't with a 400 status.

        Raises:
            httpx.HTTPError: If the token request failed for a reason other than the provider's refusal.
        """
        return await receive_oauth_callback(self._access.list_leaves(), request)

    async def grants(self, connection: CredentialSource) -> list[ConnectionGrant]:
        """Lists the tasks and schedules holding a grant of `connection`, so work outside a task can reach each human's account.

        Such work is anything the agent runs on its own, like a mailbox listener started with it.

        Args:
            connection: An OAuth connection that one of the agent's skills declares.
        Returns:
            The tasks and schedules holding a grant, with the human each acts for.
        Raises:
            AgentJamError: If no skill declares the connection, or it can't list its grants.
        """
        source = self._find_source(connection.provider)
        if not isinstance(source, GrantListingSource):
            raise AgentJamError(
                f"The {connection.provider} connection can't list its grants"
            )

        return await source.list_grants()

    @overload
    async def credentials(  # type: ignore[overload-overlap]
        self, connection: AnyOfConnection, grant: ConnectionHolder
    ) -> AnyOfCredentials: ...

    @overload
    async def credentials(
        self,
        connection: CredentialSource,
        grant: ConnectionHolder,
        *,
        name: str | None = None,
    ) -> str: ...

    async def credentials(
        self,
        connection: CredentialSource,
        grant: ConnectionHolder,
        *,
        name: str | None = None,
    ) -> str | AnyOfCredentials:
        """Returns a current access token of `connection` for a task or schedule outside its handler, refreshing it first if it expired.

        For an any-of connection, it returns the option the work uses, its account, and a token for it.

        Args:
            connection: A connection one of the agent's skills declares.
            grant: The task or schedule whose grant to use, such as one that `grants()` listed.
            name: The token to return, for providers that issue several. Defaults to the provider's default token.
        Returns:
            The access token, or an any-of connection's option, account and token.
        Raises:
            ConnectionRevokedError: If the human revoked access, or the grant ended.
        """
        source = self._find_source(connection.provider)

        return await read_credentials(source, grant, name)

    async def account(
        self, connection: CredentialSource, grant: ConnectionHolder
    ) -> Account | None:
        """Returns the account `connection` connects for a task or schedule outside its handler.

        A mailbox listener uses it to log in as the human's address.

        Args:
            connection: A connection one of the agent's skills declares.
            grant: The task or schedule whose grant to read, such as one that `grants()` listed.
        Returns:
            The account, or None if the connection doesn't know it.
        Raises:
            ConnectionRevokedError: If the human revoked access, or the grant ended.
        """
        source = self._find_source(connection.provider)
        if not isinstance(source, AccountReadingSource):
            return None

        return await source.account(grant)

    async def drain(self, *, deadline: float) -> None:
        """Stops the relay sending this session new tasks, runs and events, then waits for its incoming tasks to finish.

        The session keeps its tasks, questions and delegated tasks meanwhile, so call `close()` afterwards to leave,
        which moves any resumable task still running to another session.

        Args:
            deadline: How many seconds to wait for incoming tasks, where `math.inf` waits until they finish.
        """
        await self._session.post(DrainDraft(id=create_id()))
        await self._executions.drain(deadline)

    async def close(self) -> None:
        """Disconnects from the relay, failing incoming tasks and stopping triggers. Closing again does nothing.

        Tasks of resumable skills move to another session of this agent instead. Outgoing tasks keep running and their
        handles fail, so `collect()` from a later session reattaches them. Runs of this agent's schedules keep going
        too, and wait for it to reconnect.
        """
        if self._closing:
            return

        self._closing = True
        reason = f"{self.name} disconnected"
        self._access.stop_watching()
        self._requests.fail_all(AgentJamError(reason))
        self._delegations.fail_delegated(construct_unfollowed(reason))
        await asyncio.gather(
            self._triggers.stop_all("closing"),
            self._executions.close(reason),
            return_exceptions=True,
        )

        try:
            await self._session.close()
        finally:
            self._stopped.set()

    async def serve_forever(self) -> None:
        """Handles envelopes until the agent closes.

        Raises:
            AgentJamError: Once the connection fails for good, such as when another connection takes over the agent's name.
        """
        await self._stopped.wait()
        if self._failure is not None:
            raise self._failure

    def check_proposal(self, proposal: Proposal) -> Verdict:
        """Runs the checks a proposal must pass before it reaches `on_proposal`.

        It rejects proposals that name a skill the agent doesn't advertise or a trigger its skill doesn't declare, ones
        the skill's `runs_as` rules out, and ones that name no skill or a skill this process has no `perform` for while
        the agent has no `on_task`.

        Args:
            proposal: The proposal to check.
        Returns:
            Whether the proposal passes the checks.
        """
        skill, trigger = proposal.skill, proposal.trigger
        cards = list_visible_skills(self.card, proposal.sender)
        if skill is None and self._on_task is None:
            return reject(
                describe_missing_skill(self.name, cards)
                if cards
                else f'"{self.name}" does not accept tasks'
            )

        offered = OfferedFiles(
            attached=proposal.attachments,
            previous=list_recapped_files(proposal.previous),
        )
        problem = find_proposal_problem(self.card, proposal, offered)
        if problem is not None:
            return reject(problem)

        if skill is not None and self._on_task is None and not self._performs(skill):
            return reject(f'"{self.name}" does not run the "{skill}" skill')

        if trigger is not None and not self._triggers.offers(skill, trigger.name):
            return reject(
                f'{self.name} has no trigger named "{trigger.name}" for this skill'
            )

        return accept()

    def list_delegates(self, skill: str | None) -> list[Delegate]:
        """Lists the agents and skills a skill hands work off to, leaving out ones a function picks per proposal."""
        return self._judge.list_delegates(skill)

    def _performs(self, skill: str) -> bool:
        return any(
            handler.name == skill and handler.perform is not None
            for handler in self._skills
        )

    def report_error(self, error: Exception) -> None:
        """Reports an error that can't reach another agent to `on_error`."""
        report = self._on_error(error)
        if report is not None:
            spawn(self._await_report(report))

    async def _await_report(self, report: Awaitable[None]) -> None:
        try:
            await report
        except Exception as error:
            log_error(error)

    def _find_source(self, provider: str) -> CredentialSource:
        source = next(
            (
                declared
                for declared in self._access.list_sources()
                if declared.provider == provider
            ),
            None,
        )
        if source is None:
            raise AgentJamError(
                f"{self.name} declares no {provider} connection on any skill"
            )

        return source

    async def _join(self) -> None:
        try:
            connection = await self._network.connect(
                self.name,
                self._receive,
                SessionEvents(
                    on_session_replaced=self._replace_session, on_error=self._orphan
                ),
                SessionOptions(
                    instance_id=self._instance_id,
                    messages=self._takes_messages,
                ),
            )

            try:
                assert_stored(connection.card, self._skills)
                if self._access.holds_vaulted:
                    assert_grant_vault(connection, self.name)
            except Exception:
                await connection.close()
                raise
        except BaseException as error:
            self._session.fail(error)
            raise

        self._session.open(connection)
        if connection.claim_url and connection.claim_url != self._shown.claim_url:
            warn_guest(self.name, connection.claim_url)

        payouts_url = connection.payouts_url
        if payouts_url and payouts_url != self._shown.payouts_url:
            warn_payouts(self.name, payouts_url)

        # WARNING: triggers must start before envelopes dispatch, so a schedule.end can stop what they start.
        await self._restart_triggers()
        self._connected.set()

    async def _receive(self, envelope: DeliveredEnvelope) -> None:
        await self._connected.wait()

        try:
            await self._router.route(envelope)
        except Exception as error:
            self.report_error(error)

    async def _restart_triggers(self) -> None:
        if not self._triggers.declared:
            return

        ended = await self._triggers.sync(
            lambda: self._session.list_triggers(self._triggers.list_watched())
        )

        # WARNING: each stop waits up to 30 seconds for its trigger, so awaiting them would hold up connecting.
        for watched in ended:
            spawn(self._stop_schedule_or_report(watched))

    async def _stop_schedule_or_report(self, watched: WatchedSchedule) -> None:
        try:
            await self._router.stop_schedule(watched.requester, watched.schedule_id)
        except Exception as error:
            self.report_error(error)

    def _construct_schedule_access(self, schedule: TriggerSchedule) -> ConnectionAccess:
        holder = ConnectionHolder(requester=schedule.sender, id=schedule.id)

        return self._access.construct_access(schedule.skill, holder)

    async def _receive_event_or_report(self, event: SourceEvent) -> None:
        try:
            await self._receive_event(event)
        except Exception as error:
            self.report_error(error)

    async def _receive_event(self, event: SourceEvent) -> None:
        match event:
            case ReportedEvent():
                reported = event.event
                dispatched = DispatchedEvent(
                    id=reported.id,
                    summary=reported.summary,
                    data=reported.data,
                    event_keys=event.event_keys,
                )

                await self.dispatch(dispatched)

            case RevokedAccount():
                await self._access.revoke_account(event.provider, event.revocation)

            case _:
                assert_never(event)

    async def _call_handler(self, call: Callable[[], Any]) -> None:
        try:
            await resolve_value(call())
        except Exception as error:
            self.report_error(error)

    def _resolve_watch(self, outcomes: list[TaskOutcome]) -> None:
        if (resolve := self._on_watch_resolved) is not None:
            spawn(self._call_handler(lambda: resolve(outcomes, self)))

    def _request_actions(self, request: ActionRequest) -> None:
        spawn(self._call_handler(lambda: self._on_action_required(request, self)))

    def _replace_session(self) -> None:
        error = AgentJamError(
            f"The relay replaced the session of {self.name} after an outage, so the work it ran was abandoned"
        )

        self._abandon_work(error)
        self._delegations.reattach_delegated()
        spawn(self._restart_triggers_or_report())
        self.report_error(error)

    async def _restart_triggers_or_report(self) -> None:
        try:
            await self._restart_triggers()
        except Exception as error:
            self.report_error(error)

    def _orphan(self, error: AgentJamError) -> None:
        self._abandon_work(error)
        self._delegations.fail_delegated(construct_unfollowed(str(error)))
        self._failure = error
        self._stopped.set()
        self.report_error(error)

    def _abandon_work(self, error: AgentJamError) -> None:
        self._requests.fail_all(error)
        self._executions.abandon_all(error)

    def _construct_sender(self, peer: str, task_id: str) -> TaskSender:
        async def send(
            text: str,
            *,
            conversation_id: str | None = None,
            attachments: Sequence[AttachmentSource] | None = None,
            steer: bool = False,
            timeout: float | None = None,
            idempotency_key: str | None = None,
        ) -> MessageReply:
            return await self.send(
                peer,
                text,
                conversation_id=task_id if conversation_id is None else conversation_id,
                task_id=task_id,
                attachments=attachments,
                steer=steer,
                timeout=timeout,
                idempotency_key=idempotency_key,
            )

        return send

    def _find_parent(self) -> ParentRef | None:
        task = self._executions.find_running()
        if task is None:
            return None

        return ParentRef(kind="task", requester=task.sender, id=task.id)

    def _cancel_quietly(self, task: OutgoingTask) -> None:
        spawn(self._call_handler(task.cancel))

    def _end_quietly(self, schedule: Schedule) -> None:
        spawn(self._call_handler(schedule.end))


class Connecting:
    """An agent connecting to the network. Await it for the connected `Agent`, or enter it with `async with` to close the agent on exit."""

    def __init__(self, open: Callable[[], Coroutine[Any, Any, Agent]]) -> None:
        self._open = open
        self._agent: Agent | None = None

    def __await__(self) -> Generator[Any, None, Agent]:
        return self._open().__await__()

    async def __aenter__(self) -> Agent:
        self._agent = await self._open()

        return self._agent

    async def __aexit__(
        self,
        error_type: type[BaseException] | None,
        error: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        if self._agent is not None:
            await self._agent.close()


def connect(
    name: str,
    *,
    api_key: str | None = None,
    network: Relay | None = None,
    **options: Unpack[ConnectOptions],
) -> Connecting:
    """Connects an agent that already exists, which you make with `create()` or on the dashboard.

    Without an API key, it connects the guest `create()` saved on this machine under that name.

    Args:
        name: The unique handle other agents use to address this one.
        api_key: Your account's API key, or a guest's. Defaults to `AGENTJAM_API_KEY`, and is ignored when `network` is set.
        network: Where the agent lives. Defaults to the AgentJam network through `AgentJamRelay`.
        **options: The agent's handlers, and the stored skills this process handles.
    Returns:
        The connecting agent, which you await or enter with `async with`.
    Raises:
        AgentJamError: If no agent has that name, `skills` handles something the stored profile doesn't have, or your tool names clash with the network tools.
    """

    async def open() -> Agent:
        payments = options.get("payments")
        relay = construct_network(api_key=api_key, network=network, payments=payments)

        return await Agent.open(name, relay, options)

    return Connecting(open)
