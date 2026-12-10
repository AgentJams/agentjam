import asyncio
import contextvars
import math
import time
from collections.abc import (
    AsyncIterable,
    AsyncIterator,
    Awaitable,
    Callable,
    Mapping,
    Sequence,
)
from contextlib import AbstractAsyncContextManager, aclosing, asynccontextmanager
from dataclasses import dataclass, field
from functools import partial
from typing import Any, Protocol, TypeAlias, cast, overload

from pydantic_core import to_jsonable_python
from typing_extensions import TypeVar

from agentjam._any_of import AnyOfConnection, AnyOfCredentials
from agentjam._artifacts import (
    MAX_TEXT_ARTIFACT_BYTES,
    ArtifactChunk,
    ArtifactSource,
    Backlog,
    assert_artifact_key,
    encode,
    encode_upload,
    require_bytes,
)
from agentjam._attachments import AttachmentSource
from agentjam._connections import CredentialSource
from agentjam._content import (
    LocalLabeledContent,
    peek_stream,
    unlabel,
)
from agentjam._errors import (
    AccessRequiredError,
    AgentJamError,
    AgentNotFoundError,
    MessageFailedError,
    MessagesNotAcceptedError,
    ReassignedError,
    TaskCanceledError,
    TaskCommittedError,
    TimeoutError,
    UncoveredCostError,
    describe_error,
)
from agentjam._files import DiskFile, File, StreamedFile, UploadSource
from agentjam._inputs import (
    SchemaField,
    ValueProblem,
    config_problem,
    output_problem,
    parse_value,
)
from agentjam._principals import resolve_chain_principal
from agentjam._protocol import (
    ArtifactEnvelope,
    CommitEnvelope,
    CompleteEnvelope,
    CostDraft,
    FailEnvelope,
    SubscriptionRef,
    TaskEndCode,
    TaskEnvelope,
    TaskRef,
    UpdateEnvelope,
)
from agentjam._recaps import list_recapped_files
from agentjam._signals import Signal, guard
from agentjam._skill_checks import OfferedFiles, match_requirements
from agentjam._tasks.access import AccessOptions
from agentjam._tasks.updates import TaskUpdate, settle_step
from agentjam._types import (
    Account,
    Attachment,
    ConnectionFetch,
    CostPlusPrice,
    DeclaredConnection,
    Delegate,
    FiredEvent,
    HistoryPage,
    HistoryQuery,
    IncomingMessage,
    JsonObject,
    MessageReply,
    OutputT,
    Price,
    SecretConnection,
    SkillCard,
    SkillHandler,
    TaskEnding,
    TaskInbox,
    TaskRecap,
    TriggerCard,
    UpdateStatus,
)
from agentjam._utils import create_id, spawn

T = TypeVar("T")
InputT_co = TypeVar("InputT_co", covariant=True, default=Any)

UNANSWERED = (
    TimeoutError,
    AgentNotFoundError,
    MessagesNotAcceptedError,
    MessageFailedError,
)

TaskOutput: TypeAlias = ArtifactSource | list[ArtifactSource] | None
"""What `on_task` may return: nothing, one artifact source, or several to send in order."""

COST_REPORT_INTERVAL = 1.0


async def is_access_required(read: Callable[[], Awaitable[object]]) -> bool:
    try:
        await read()
    except AccessRequiredError:
        return True

    return False


HOLD_MARKS = (0.5, 1.0)


def find_chain_root(id: str, previous: TaskRecap | None) -> str:
    if previous is None:
        return id

    return previous.id if previous.follow_up is None else previous.follow_up.root


@dataclass(frozen=True)
class TaskChain:
    """The follow-up chain a task belongs to."""

    root: str
    """The id of the chain's first task, which is the task's own id when it follows up on nothing."""


class IncomingTask(Protocol[InputT_co]):
    """A task this agent accepted. It's passed to its skill's `perform` or `on_task`, and available through `current_task()`."""

    @property
    def id(self) -> str:
        """The task's unique id."""
        ...

    @property
    def sender(self) -> str:
        """The agent that proposed the task."""
        ...

    @property
    def principal(self) -> str:
        """The human whose request started the task's chain, as their email or `guest:<agent>` for a chain no human started."""
        ...

    @property
    def text(self) -> str:
        """The requester's description of the task."""
        ...

    @property
    def skill(self) -> str | None:
        """The name of the skill the task calls for, if the requester named one."""
        ...

    @property
    def input(self) -> InputT_co:
        """The requester's structured input, parsed by the skill's `input` schema when it has one, so its validators ran."""
        ...

    @property
    def attachments(self) -> list[Attachment]:
        """The files the requester attached, already downloaded."""
        ...

    @property
    def included(self) -> Mapping[str, Attachment]:
        """The file that met each of the skill's attachment requirements, by requirement key: the first attached file
        that matches it, or else the first matching file artifact of the task this one follows up on."""
        ...

    @property
    def previous(self) -> TaskRecap | None:
        """What the earlier task this one follows up on asked for and produced, when it's a follow-up."""
        ...

    @property
    def chain(self) -> TaskChain:
        """The follow-up chain the task belongs to."""
        ...

    @property
    def schedule_id(self) -> str | None:
        """The schedule this task is a run of, if any."""
        ...

    @property
    def run(self) -> int | None:
        """The run's number, starting from 1, if the task is a run of a schedule."""
        ...

    @property
    def event(self) -> FiredEvent | None:
        """The trigger event that started this run, with its trigger's name and parsed data, if it's a run of a trigger
        schedule."""
        ...

    @property
    def resumed(self) -> bool:
        """Whether another session of this agent started the task before it left, so the work may be partly done."""
        ...

    @property
    def attempt(self) -> int:
        """Which attempt at the task this is: 1 for the first, plus one for each time it resumed."""
        ...

    @property
    def handed_over(self) -> bool:
        """Whether this attempt left the session for another session to resume.

        That's when the task moved, or this session left it running when it drained or closed. Check it to keep what
        the resumed attempt needs alive, such as not closing a sandbox in `finally`. It stays false for cancellations,
        failures and disconnects.
        """
        ...

    @property
    def held_cents(self) -> float | None:
        """What the relay holds from the requester for this task, in cents, which caps what it can charge until the hold grows.

        It's None for free tasks and on relays that don't hold funds.
        """
        ...

    @property
    def cancellation(self) -> Exception | None:
        """Why the task stopped, such as a `TaskCanceledError` once its requester canceled it, or None while it runs.

        `on_task` gets an `asyncio.CancelledError` at its next await once it's set. A `ReassignedError` means the task
        moved to another session of this agent, after which nothing this session sends for it reaches the requester.
        """
        ...

    async def update(
        self,
        text: str,
        *,
        status: UpdateStatus | None = None,
        key: str | None = None,
        group: str | None = None,
    ) -> TaskUpdate:
        """Sends a progress update to the requester, which the returned handle revises in place.

        Revise a `"working"` "Editing main.ts" into a completed "Edited main.ts", say. Does nothing once the task has
        ended.

        Args:
            text: The update to show the requester.
            status: Where the update stands, `"completed"` by default.
            key: The key of an earlier update this one revises. Defaults to a new key.
            group: A label to collapse the update under alongside others sharing it, such as a subagent's name.
        Returns:
            The update, once it has been sent.
        """
        ...

    def step(
        self,
        text: str,
        *,
        done: str | None = None,
        key: str | None = None,
        group: str | None = None,
    ) -> AbstractAsyncContextManager[TaskUpdate]:
        """Shows `text` as a `"working"` update while the block runs, then settles it.

        The update completes with `done` once the block exits, or fails once it raises, and the error propagates. An
        update the block already settled itself is left as it is, so the block can complete it with text it only learns
        as it works. Does nothing once the task has ended.

        Args:
            text: The update to show while the block runs, such as "Reading the logs".
            done: The text to settle on, such as "Read the logs". Defaults to `text`.
            key: The key of an earlier update this one revises. Defaults to a new key.
            group: A label to collapse the update under alongside others sharing it, such as a subagent's name.
        Returns:
            A context manager yielding the update to revise.
        """
        ...

    async def send(
        self,
        text: str,
        *,
        conversation_id: str | None = None,
        attachments: Sequence[AttachmentSource] | None = None,
        timeout: float | None = None,
        idempotency_key: str | None = None,
    ) -> MessageReply:
        """Sends the requester a message about this task and returns its reply, waiting until the task ends by default.

        It reaches the session that proposed the task, in a conversation named after the task unless
        `conversation_id` names another, since a human may need to answer. Use `send_with_default()` for a reply
        the task can do without.

        Args:
            text: The message to send.
            conversation_id: The conversation to continue.
            attachments: Files to attach, at most 10 of up to 5 GiB each and 8 GiB together, forwarding those received from a task this agent is part of without downloading or uploading them again.
            timeout: How long to wait for the reply, in seconds. Defaults to waiting until the task ends.
            idempotency_key: Makes retrying safe, since the requester answers a repeat instead of handling it twice.
        Returns:
            The requester's reply, with its files downloaded.
        Raises:
            AgentNotFoundError: If the session that proposed the task is gone.
            MessagesNotAcceptedError: If the requester connected without `on_message`.
            MessageFailedError: If the requester replies with an error, such as when its `on_message` raises.
            TimeoutError: If `timeout` is set and no reply arrives within it.
        """
        ...

    async def send_with_default(
        self,
        text: str,
        timeout: float,
        fallback: T,
        *,
        conversation_id: str | None = None,
        attachments: Sequence[AttachmentSource] | None = None,
        idempotency_key: str | None = None,
    ) -> MessageReply | T:
        """Sends the requester a message about this task like `send()`, but returns `fallback` when no reply can come.

        That's when the reply takes longer than `timeout`, the session that proposed the task is gone, or the
        requester takes no messages or fails to answer. It's a shorthand for wrapping `send()` in a try/except for those errors, for a
        task that can go on without an answer. Use `send()` when the task can't go on without one.

        Args:
            text: The message to send.
            timeout: How long to wait for the reply, in seconds.
            fallback: What to return when no reply can come.
            conversation_id: The conversation to continue.
            attachments: Files to attach, at most 10 of up to 100 MiB each.
            idempotency_key: Makes retrying safe, since the requester answers a repeat instead of handling it twice.
        Returns:
            The requester's reply, with its files downloaded, or `fallback`.
        Raises:
            asyncio.CancelledError: Once the task is canceled, fails or moves to another session, like the rest of
                its work, with the reason in `cancellation`.
        """
        ...

    def open_inbox(self) -> TaskInbox:
        """Opens the task's inbox, so the requester's messages about the task queue up for the work in progress.

        They no longer reach `on_message`, and each is answered right away with an acknowledgement. It closes once the task ends.

        Returns:
            The inbox, which every call shares.
        """
        ...

    async def deliver(self, source: ArtifactSource) -> None:
        """Sends an artifact right away, streaming async iterables. Does nothing once the task has ended.

        Requesters keep only the latest delivery of each key that `artifact()` names, so repeated deliveries replace it.

        Args:
            source: The artifact content, optionally labeled with `artifact()`.
        Raises:
            AgentJamError: If the artifact's key isn't a string of 1 to 256 characters, which also fails the task.
        """
        ...

    def increment_cost(self, cost_cents: float) -> None:
        """Adds to the task's running cost, which a `cost_plus` skill charges plus its markup once the task completes or
        its requester cancels it.

        Call it as each cost is incurred, such as after every model step: the SDK adds up the increments and reports the
        running total to the relay in batches, so there's no need to round or accumulate costs first. A task that never
        calls it costs nothing.

        Args:
            cost_cents: The cost to add, in cents, which may be fractional down to a millionth of a cent, such as 0.0137.
        Raises:
            AgentJamError: If `cost_cents` isn't a finite number of at least 0.
        """
        ...

    async def commit(self, *, cost_cents: float | None = None) -> None:
        """Commits to an action that can't be undone, such as a purchase, after which the requester can't cancel the task.

        Only an irreversible skill's tasks can commit, and a `cost_plus` one first grows `held_cents` to cover its
        running cost with the action's cost added, plus the skill's markup.

        Args:
            cost_cents: The action's cost in cents, added to the running cost once the commit is recorded.
        Raises:
            UncoveredCostError: If the requester can't fund the cost plus the skill's markup, which commits nothing.
            AgentJamError: If the skill isn't irreversible, the task has ended, or a `cost_plus` task has no cost.
        """
        ...

    @overload
    async def credentials(  # type: ignore[overload-overlap]
        self, connection: AnyOfConnection
    ) -> AnyOfCredentials: ...

    @overload
    async def credentials(
        self, connection: CredentialSource, name: str | None = None
    ) -> str: ...

    async def credentials(
        self, connection: CredentialSource, name: str | None = None
    ) -> str | AnyOfCredentials:
        """Gets an access token for the requester's account through `connection`, refreshing it when it expired.

        For an any-of connection, it gets the option the task uses, such as `gmail` or `outlook`, with its account
        and a current access token for it.

        Args:
            connection: A connection in the `connections` of the task's skill.
            name: The token to get, such as Slack's `user` token, for a provider that issues several.
        Returns:
            A current access token, or an any-of connection's option, account and token.
        Raises:
            ConnectionRevokedError: If the account is no longer connected.
            AgentJamError: If the task's skill doesn't declare `connection`, or the grant has no token named `name`.
        """
        ...

    async def account(self, connection: CredentialSource) -> Account | None:
        """Gets the requester's account through `connection`, such as their Slack workspace and user.

        Args:
            connection: A connection in the `connections` of the task's skill.
        Returns:
            The account, or None if the connection doesn't know it.
        Raises:
            ConnectionRevokedError: If the account is no longer connected.
            AgentJamError: If the task's skill doesn't declare `connection`.
        """
        ...

    async def require_access(
        self,
        connection: DeclaredConnection,
        *,
        reason: str,
        verify: Callable[[], Awaitable[bool] | bool],
        url: str | None = None,
    ) -> None:
        """Asks the requester's human for access the task turned out to lack, then waits until `verify` passes.

        The relay passes the link up the chain to the human, so nothing needs relaying. Gather and verify all
        access before `commit()`, since a committed task can't wait on the human.

        Args:
            connection: A connection in the `connections` of the task's skill.
            reason: What the human must do, shown beside the link, such as "Give the app access to acme/api".
            verify: Checks whether the task has the access it needs yet, such as by fetching what it lacked.
            url: Where the human grants the access. Defaults to the connection's own page for it.
        Raises:
            TaskCanceledError: If the human didn't act within an hour, or the requester canceled the task.
            TaskCommittedError: If the task was committed, which also fails the task.
            AgentJamError: If the task has ended, its skill doesn't declare `connection`, or no link is known.
        """
        ...

    def connection_fetch(self, connection: SecretConnection) -> ConnectionFetch:
        """Returns a fetch that sends requests to a secret connection's provider through the platform's proxy.

        The proxy adds the human's credential, so the agent never sees it. Pass a path under the credential's base URL,
        such as `/api/search`, or a full URL under it.

        Args:
            connection: A secret connection in the `connections` of the task's skill.
        Returns:
            A fetch that raises `ConnectionRevokedError` once the credential is gone and `RequestRefusedError` for requests the platform refuses.
        Raises:
            AgentJamError: If the task's skill doesn't declare `connection` as a secret connection.
        """
        ...

    async def connection_config(self, connection: SecretConnection) -> dict[str, str]:
        """Gets the non-secret fields the human entered for a secret connection, such as their Grafana URL.

        Args:
            connection: A secret connection in the `connections` of the task's skill.
        Returns:
            The non-secret fields by name.
        Raises:
            ConnectionRevokedError: If the credential is gone.
            AgentJamError: If the task's skill doesn't declare `connection` as a secret connection.
        """
        ...

    async def prepare(self, delegates: list[Delegate]) -> None:
        """Asks agents this task is about to hand work off to for the accounts their skills need.

        The requester's human connects them now rather than once each handoff starts, so prepare only the delegates
        the task will use. Does nothing once the task has ended, and reports the ones that couldn't prepare to `on_error`.

        Args:
            delegates: The agents and the skills of theirs the task will call for.
        """
        ...

    async def list_history(
        self, *, cursor: str | None = None, limit: int | None = None
    ) -> HistoryPage:
        """Lists the ended tasks this agent ran before this one, newest first.

        That's earlier runs of its schedule for a run, or earlier tasks of its skill for the same human for a one-off.
        Recall what any of them produced with `recall_task()`.

        Args:
            cursor: The `next` of an earlier page.
            limit: The page size.
        Returns:
            A page of past tasks, with `next` set when older ones remain.
        Raises:
            AgentJamError: If the relay doesn't keep tasks, or the query is invalid.
        """
        ...

    async def last_run(self) -> TaskRecap | None:
        """Recaps the most recent run of this task's schedule that completed before this one.

        It pages through `list_history()` and recalls the run it finds, such as to pick up where that run left off.

        Returns:
            What the run asked for and produced, or None when no earlier run completed or the task isn't a run.
        Raises:
            AgentJamError: If the relay doesn't keep tasks.
        """
        ...

    async def set_output(
        self, skill: SkillHandler[Any, OutputT], value: OutputT
    ) -> None:
        """Sets the task's structured output, which the requester reads with `get_output()` once the task completes.

        A task whose skill has an output schema must set it before it completes, and setting it again replaces it.

        Args:
            skill: The skill the task calls for, with its `output` schema.
            value: The output, matching the schema.
        Raises:
            AgentJamError: If the task calls for another skill, or the schema refuses the output.
        """
        ...

    def subscribe(self, config: dict[str, Any]) -> None:
        """Subscribes the requester to the trigger the skill's `subscribes` names, starting once the task completes.

        A one-off task of such a skill must call it before it completes. It does nothing when the requester opted out,
        and calling it again replaces the config.

        Args:
            config: The trigger's config, matching its schema, such as the id of the post to watch.
        Raises:
            AgentJamError: If the skill declares no `subscribes`, the task is a run of a schedule, or the trigger's schema refuses `config`.
        """
        ...


class TaskSender(Protocol):
    """Sends a message about one task to the agent on its other side."""

    async def __call__(
        self,
        text: str,
        *,
        conversation_id: str | None = None,
        attachments: Sequence[AttachmentSource] | None = None,
        steer: bool = False,
        timeout: float | None = None,
        idempotency_key: str | None = None,
    ) -> MessageReply: ...


@dataclass(frozen=True)
class ConnectionAccess:
    """How a task or schedule reaches the accounts its skill's connections hold."""

    credentials: Callable[
        [CredentialSource, str | None], Awaitable[str | AnyOfCredentials]
    ]
    account: Callable[[CredentialSource], Awaitable[Account | None]]
    connection_fetch: Callable[[SecretConnection], ConnectionFetch]
    connection_config: Callable[[SecretConnection], Awaitable[dict[str, str]]]


@dataclass(frozen=True)
class ParsedInput:
    """A task's input as its skill's input schema parsed it."""

    value: Any


@dataclass(frozen=True, kw_only=True)
class TaskDetails:
    id: str
    sender: str
    text: str
    access: ConnectionAccess
    principal: str | None = None
    skill: str | None = None
    input: JsonObject | None = None
    parsed_input: ParsedInput | None = None
    attachments: list[Attachment] = field(default_factory=list)
    previous: TaskRecap | None = None
    schedule_id: str | None = None
    run: int | None = None
    event: FiredEvent | None = None
    attempt: int = 1
    resumable: bool = False
    """Whether another session of this agent picks the task up once this one leaves, rather than it failing."""
    price: Price | None = None
    card: SkillCard | None = None
    is_self: bool = False
    held_cents: float | None = None
    subscribed_trigger: TriggerCard | None = None
    """The trigger the skill's `subscribes` names, whose schema a subscription's config must match."""
    is_opted_out: bool = False
    """Whether the requester opted out of the subscription the skill's `subscribes` starts."""


@dataclass(frozen=True)
class ExecutionLink:
    post: Callable[[TaskEnvelope | CostDraft], Awaitable[None]]
    send: TaskSender
    upload: Callable[[UploadSource, Signal], Awaitable[str]]
    """Uploads a file artifact, raising when the relay can't store files."""
    prepare: Callable[[list[Delegate]], Awaitable[None]]
    list_history: Callable[[HistoryQuery], Awaitable[HistoryPage]]
    recall: Callable[[TaskRef], Awaitable[TaskRecap]]
    require_access: Callable[
        [DeclaredConnection, AccessOptions, Signal], Awaitable[None]
    ]
    reconnect: Callable[[CredentialSource, AccessOptions, Signal], Awaitable[None]]
    """Waits on the human to connect the connection again at a fresh link, such as after its provider stopped honoring the grant."""


current: contextvars.ContextVar["TaskExecution | None"] = contextvars.ContextVar(
    "agentjam_task", default=None
)


def current_task() -> IncomingTask | None:
    """Looks up the task being executed in the current context.

    Returns:
        The current task, or None outside a task.
    """
    return current.get()


def current_execution() -> "TaskExecution | None":
    return current.get()


def to_sources(output: TaskOutput) -> list[ArtifactSource]:
    if output is None:
        return []

    return output if isinstance(output, list) else [output]


def parse_output(skill: SkillHandler[Any, OutputT], output: JsonObject) -> OutputT:
    if skill.output is None:
        raise AgentJamError(
            f'The "{skill.name}" skill has no output schema to parse its output with'
        )

    parsed = parse_value(skill.name, "output", skill.output, output)
    if isinstance(parsed, ValueProblem):
        raise AgentJamError(parsed.problem)

    return cast(OutputT, parsed.value)


class Inbox:
    """The requester's messages about a running task, queued until the work in progress takes them."""

    def __init__(self) -> None:
        self._messages: list[IncomingMessage] = []

    def take(self) -> list[IncomingMessage]:
        taken, self._messages = self._messages, []

        return taken

    def push(self, message: IncomingMessage) -> None:
        self._messages.append(message)


class TaskExecution:
    """A task this agent runs, which reports its progress and outcome to the requester.

    Invariant: a task sends exactly one terminal envelope, and `task.complete` follows the last chunk of every
    delivered artifact. A `task.update` follows every streamed piece read before it was sent. Nothing is sent
    once the task has ended.
    """

    def __init__(self, details: TaskDetails, link: ExecutionLink) -> None:
        self.id = details.id
        self.sender = details.sender
        self.principal = resolve_chain_principal(details.principal, details.sender)
        self.text = details.text
        self.skill = details.skill
        self.input: Any = (
            details.input
            if details.parsed_input is None
            else details.parsed_input.value
        )
        self.attachments = details.attachments
        self.included: Mapping[str, Attachment] = match_requirements(
            None if details.card is None else details.card.attachments,
            OfferedFiles(
                attached=details.attachments,
                previous=list_recapped_files(details.previous),
            ),
        ).included
        self.previous = details.previous
        self.chain = TaskChain(root=find_chain_root(details.id, details.previous))
        self.schedule_id = details.schedule_id
        self.run = details.run
        self.event = details.event
        self.attempt = details.attempt
        self.resumable = details.resumable
        self.signal = Signal()
        self._access = details.access
        self._price = details.price
        self._card = details.card
        self._is_self = details.is_self
        self._held = details.held_cents
        self._subscribed_trigger = details.subscribed_trigger
        self._is_opted_out = details.is_opted_out
        self._link = link
        self._deliveries: list[asyncio.Task[None]] = []
        self._backlogs: set[Backlog] = set()
        self._settled = asyncio.Event()
        self._ended = False
        self._handed_over = False
        self.ending = TaskEnding(status="stopped")
        self._cost_cents: float | None = None
        self._reported_cents = 0.0
        self._reported_at = -math.inf
        self._cost_report: asyncio.TimerHandle | None = None
        self._inbox: Inbox | None = None
        self._output: JsonObject | None = None
        self._subscription: SubscriptionRef | None = None

    @property
    def resumed(self) -> bool:
        return self.attempt > 1

    @property
    def handed_over(self) -> bool:
        return self._handed_over

    @property
    def held_cents(self) -> float | None:
        return self._held

    @property
    def cancellation(self) -> Exception | None:
        reason = self.signal.reason

        return reason if isinstance(reason, Exception) else None

    def set_held_cents(self, held_cents: float) -> None:
        """Records what the relay holds for the task once its hold changed."""
        self._held = held_cents

    async def wait_settled(self) -> None:
        """Waits until the task has ended and its terminal envelope, if any, has been sent."""
        await self._settled.wait()

    async def update(
        self,
        text: str,
        *,
        status: UpdateStatus | None = None,
        key: str | None = None,
        group: str | None = None,
    ) -> TaskUpdate:
        await asyncio.gather(*(backlog.wait_for_sent() for backlog in self._backlogs))

        key = key or create_id()
        handle = TaskUpdate(self, key, text=text, status=status, group=group)
        if self._ended:
            return handle

        await self._post(
            UpdateEnvelope(
                id=create_id(),
                to=self.sender,
                task_id=self.id,
                text=text,
                key=key,
                status=status,
                group=group,
            )
        )

        return handle

    @asynccontextmanager
    async def step(
        self,
        text: str,
        *,
        done: str | None = None,
        key: str | None = None,
        group: str | None = None,
    ) -> AsyncIterator[TaskUpdate]:
        update = await self.update(text, status="working", key=key, group=group)

        async with settle_step(update, done) as step:
            yield step

    async def send(
        self,
        text: str,
        *,
        conversation_id: str | None = None,
        attachments: Sequence[AttachmentSource] | None = None,
        timeout: float | None = None,
        idempotency_key: str | None = None,
    ) -> MessageReply:
        return await self._fence_request(
            self._link.send(
                text,
                conversation_id=conversation_id,
                attachments=attachments,
                timeout=timeout,
                idempotency_key=idempotency_key,
            )
        )

    async def send_with_default(
        self,
        text: str,
        timeout: float,
        fallback: T,
        *,
        conversation_id: str | None = None,
        attachments: Sequence[AttachmentSource] | None = None,
        idempotency_key: str | None = None,
    ) -> MessageReply | T:
        try:
            return await self.send(
                text,
                conversation_id=conversation_id,
                attachments=attachments,
                timeout=timeout,
                idempotency_key=idempotency_key,
            )
        except Exception as error:
            if self.signal.reason is not None:
                raise self.signal.reason from error
            if not isinstance(error, UNANSWERED):
                raise

            return fallback

    def open_inbox(self) -> TaskInbox:
        if self._inbox is None:
            self._inbox = Inbox()

        return self._inbox

    def queue_message(self, message: IncomingMessage) -> bool:
        """Queues a requester's message about the task for the work in progress, returning whether its open inbox took it."""
        if self._ended or self._inbox is None:
            return False

        self._inbox.push(message)

        return True

    async def prepare(self, delegates: list[Delegate]) -> None:
        if not self._ended:
            await self._link.prepare(delegates)

    async def list_history(
        self, *, cursor: str | None = None, limit: int | None = None
    ) -> HistoryPage:
        return await self._link.list_history(HistoryQuery(cursor=cursor, limit=limit))

    async def last_run(self) -> TaskRecap | None:
        if self.schedule_id is None:
            return None

        cursor: str | None = None
        while True:
            page = await self.list_history(cursor=cursor, limit=100)
            last = next(
                (task for task in page.tasks if task.status == "completed"), None
            )
            if last is not None:
                return await self._link.recall(
                    TaskRef(requester=last.requester, task_id=last.id)
                )

            if page.next is None:
                return None

            cursor = page.next

    @overload
    async def credentials(  # type: ignore[overload-overlap]
        self, connection: AnyOfConnection
    ) -> AnyOfCredentials: ...

    @overload
    async def credentials(
        self, connection: CredentialSource, name: str | None = None
    ) -> str: ...

    async def credentials(
        self, connection: CredentialSource, name: str | None = None
    ) -> str | AnyOfCredentials:
        return await self._read_access(
            connection, lambda: self._access.credentials(connection, name)
        )

    async def account(self, connection: CredentialSource) -> Account | None:
        return await self._read_access(
            connection, lambda: self._access.account(connection)
        )

    def connection_fetch(self, connection: SecretConnection) -> ConnectionFetch:
        return self._access.connection_fetch(connection)

    async def connection_config(self, connection: SecretConnection) -> dict[str, str]:
        return await self._access.connection_config(connection)

    async def require_access(
        self,
        connection: DeclaredConnection,
        *,
        reason: str,
        verify: Callable[[], Awaitable[bool] | bool],
        url: str | None = None,
    ) -> None:
        options = AccessOptions(reason=reason, verify=verify, url=url)
        await self._await_human(partial(self._link.require_access, connection, options))

    async def _read_access(
        self, connection: CredentialSource, read: Callable[[], Awaitable[T]]
    ) -> T:
        """Reads through `connection`, waiting while its human connects it again once its provider stopped honoring the grant."""
        try:
            return await read()
        except AccessRequiredError as error:
            reason = error.reason

        async def verify() -> bool:
            return not await is_access_required(read)

        options = AccessOptions(reason=reason, verify=verify)
        await self._await_human(partial(self._link.reconnect, connection, options))

        return await read()

    async def _await_human(self, wait: Callable[[Signal], Awaitable[None]]) -> None:
        if self._ended:
            raise AgentJamError(
                f'Task "{self.id}" has ended, so it can\'t require access'
            )

        try:
            await wait(self.signal)
        except TaskCommittedError as error:
            await self.fail(error)
            raise

    def increment_cost(self, cost_cents: float) -> None:
        self._cost_cents = self._compute_cost(cost_cents)
        self._schedule_cost_report()

    async def commit(self, *, cost_cents: float | None = None) -> None:
        if self._ended:
            raise AgentJamError(
                f'Task "{self.id}" has ended, so it can\'t be committed'
            )

        total = (
            self._cost_cents if cost_cents is None else self._compute_cost(cost_cents)
        )
        is_cost_plus = isinstance(self._price, CostPlusPrice)

        if is_cost_plus and total is None:
            raise AgentJamError(
                f'The "{self.skill}" skill is priced cost-plus, so commit() must pass the cost_cents being committed to'
            )

        await self._post(
            CommitEnvelope(
                id=create_id(),
                to=self.sender,
                task_id=self.id,
                cost_cents=total if is_cost_plus else None,
            )
        )

        self._cost_cents = total

    async def set_output(
        self, skill: SkillHandler[Any, OutputT], value: OutputT
    ) -> None:
        self._assert_skill(skill.name, "output")

        output = to_jsonable_python(value)
        parse_output(skill, output)

        self._output = output

    def subscribe(self, config: dict[str, Any]) -> None:
        if self._card is None or self._card.subscribes is None:
            called = "no skill" if self.skill is None else f'the "{self.skill}" skill'
            raise AgentJamError(
                f"The task calls for {called}, which declares no subscribes, so it can't subscribe its requester"
            )

        if self.schedule_id is not None:
            raise AgentJamError(
                f'Task "{self.id}" is a run of schedule {self.schedule_id}, so it can\'t subscribe its requester'
            )

        if self._is_opted_out:
            return

        trigger = self._subscribed_trigger
        if trigger is not None and (problem := config_problem(trigger, config)):
            raise AgentJamError(problem)

        self._subscription = SubscriptionRef(config=config)

    async def deliver(self, source: ArtifactSource) -> None:
        try:
            assert_artifact_key(unlabel(source).key)
        except AgentJamError as error:
            # WARNING: failing the task cancels its work, so the caller must see the refusal before that failure runs.
            self._deliveries.append(spawn(self.fail(error)))
            raise

        stream = asyncio.ensure_future(guard(self._stream(source), self.signal))
        self._deliveries.append(spawn(self._fail_on_error(stream)))
        await asyncio.shield(stream)

    async def perform(
        self, work: Callable[["TaskExecution"], Awaitable[TaskOutput]]
    ) -> None:
        """Runs `work` with this task as the current one, raced against its signal, then completes or fails the task."""
        if self._ended:
            return

        context = contextvars.copy_context()
        context.run(current.set, self)

        try:
            await guard(
                asyncio.create_task(self._run(work), context=context), self.signal
            )

            problem = (
                output_problem(self._output, self._card)
                or self._find_missing_subscription()
            )
            if problem:
                raise AgentJamError(problem)

            await self._report_cost()

            if self._finish():
                self.ending = TaskEnding(status="completed")
                await self._settle(
                    CompleteEnvelope(
                        id=create_id(),
                        to=self.sender,
                        task_id=self.id,
                        cost_cents=self._cost_cents,
                        output=self._output,
                        subscription=self._subscription,
                    )
                )
        except Exception as error:
            await self.fail(error)

    async def fail(self, error: Exception) -> None:
        if not self._finish():
            return

        self.ending = TaskEnding(status="failed", error=error)
        self.signal.abort(error)
        await self._settle(
            FailEnvelope(
                id=create_id(),
                to=self.sender,
                task_id=self.id,
                error=describe_error(error),
                uncovered=error.code if isinstance(error, UncoveredCostError) else None,
            )
        )

    def cancel(self, reason: str | None, code: TaskEndCode | None = None) -> None:
        self.abandon(
            TaskCanceledError(
                reason if reason is not None else f"{self.sender} canceled the task",
                code,
            )
        )

    def abandon(self, error: AgentJamError) -> None:
        """Ends the task in this session without telling the requester, aborting its signal with `error`."""
        self._stop(error, handed_over=isinstance(error, ReassignedError))

    def hand_over(self, error: AgentJamError) -> None:
        """Leaves the task for another session to resume, aborting its signal with `error`."""
        self._stop(error, handed_over=True)

    def _stop(self, error: AgentJamError, *, handed_over: bool) -> None:
        if not self._finish():
            return

        self._handed_over = handed_over
        self.ending = TaskEnding(status="stopped", error=error)
        self.signal.abort(error)
        self._settled.set()

    async def _run(
        self, work: Callable[["TaskExecution"], Awaitable[TaskOutput]]
    ) -> None:
        for source in to_sources(await work(self)):
            await self.deliver(source)

        for delivery in self._deliveries:
            await delivery

    async def _fail_on_error(self, stream: asyncio.Future[None]) -> None:
        try:
            await stream
        except Exception as error:
            await self.fail(error)

    async def _settle(self, envelope: TaskEnvelope) -> None:
        try:
            await self._post(envelope)
        finally:
            self._settled.set()

    async def _post(self, envelope: TaskEnvelope | CostDraft) -> None:
        await self._fence_request(self._link.post(envelope))

    async def _fence_request(self, request: Awaitable[T]) -> T:
        """Abandons the task once the relay refuses `request` because the task moved to another session."""
        try:
            return await request
        except ReassignedError as error:
            self.abandon(error)
            raise

    def _compute_cost(self, increment: float) -> float:
        if not math.isfinite(increment) or increment < 0:
            raise AgentJamError(
                f"A task's cost increment must be a finite number of cents of at least 0, not {increment}"
            )

        return (self._cost_cents or 0) + increment

    @property
    def _is_cost_reported(self) -> bool:
        """Whether the relay tracks the running cost: for a `cost_plus` skill, or a task the agent proposed to itself."""
        return isinstance(self._price, CostPlusPrice) or self._is_self

    def _schedule_cost_report(self) -> None:
        if not self._is_cost_reported or self._ended:
            return

        if self._count_marks(self._cost_cents) > self._count_marks(
            self._reported_cents
        ):
            self._send_cost_report()
            return

        delay = self._reported_at + COST_REPORT_INTERVAL - time.monotonic()
        if self._cost_report is None:
            self._cost_report = asyncio.get_running_loop().call_later(
                max(0.0, delay), self._send_cost_report
            )

    def _send_cost_report(self) -> None:
        spawn(self._report_cost_or_fail())

    async def _report_cost_or_fail(self) -> None:
        try:
            await self._report_cost()
        except Exception as error:
            await self.fail(error)

    async def _report_cost(self) -> None:
        self._cancel_cost_report()

        cost_cents = self._cost_cents or 0
        is_unreported = self._is_cost_reported and cost_cents != self._reported_cents

        if self._ended or not is_unreported:
            return

        self._reported_cents = cost_cents
        self._reported_at = time.monotonic()
        await self._post(
            CostDraft(
                id=create_id(), to=self.sender, task_id=self.id, cost_cents=cost_cents
            )
        )

    def _count_marks(self, cost_cents: float | None) -> int:
        """Counts the hold marks that the charge for `cost_cents` reached."""
        if not isinstance(self._price, CostPlusPrice) or self._held is None:
            return 0

        charge = (cost_cents or 0) * (1 + self._price.markup_bps / 10_000)

        return sum(1 for mark in HOLD_MARKS if charge >= mark * self._held)

    def _find_missing_subscription(self) -> str | None:
        """Describes the subscription a one-off task of a skill with `subscribes` must start before it completes, if it hasn't."""
        subscribes = None if self._card is None else self._card.subscribes
        is_exempt = (
            self.schedule_id is not None
            or self._is_opted_out
            or self._subscription is not None
        )
        if subscribes is None or subscribes.optional or is_exempt:
            return None

        return f'The "{self.skill}" skill subscribes its requester to the "{subscribes.trigger}" trigger of the "{subscribes.skill}" skill, so its tasks must call subscribe() before they complete'

    def _assert_skill(self, name: str, field: SchemaField) -> None:
        if self.skill == name:
            return

        called = f'the "{self.skill}" skill' if self.skill else "no skill"
        raise AgentJamError(
            f'The task calls for {called}, so it has no "{name}" {field}'
        )

    def _finish(self) -> bool:
        was_running = not self._ended
        self._ended = True
        self._cancel_cost_report()

        return was_running

    def _cancel_cost_report(self) -> None:
        if self._cost_report is not None:
            self._cost_report.cancel()
            self._cost_report = None

    async def _stream(self, source: ArtifactSource) -> None:
        labeled = unlabel(source)
        content = labeled.content
        if isinstance(content, bytes):
            content = File(content)

        if isinstance(content, File | DiskFile):
            await self._send_upload(content, labeled)
            return

        text = await self._upload_bytes(content, labeled)
        if text is None:
            return

        backlog = Backlog()
        self._backlogs.add(backlog)
        encoded = encode(
            text,
            name=labeled.name,
            mime_type=labeled.mime_type,
            key=labeled.key,
            backlog=backlog,
        )

        try:
            async with aclosing(encoded) as chunks:
                async for chunk in chunks:
                    if self._ended:
                        return

                    await self._post(self._construct_artifact(chunk))
        finally:
            self._backlogs.discard(backlog)
            backlog.close()

    async def _upload_bytes(
        self, content: str | AsyncIterable[str | bytes], labeled: LocalLabeledContent
    ) -> str | AsyncIterable[str | bytes] | None:
        """Uploads a stream of bytes, or a string past the cap on a text artifact, as a file, or hands back text to stream
        live."""
        if isinstance(content, str):
            data = content.encode()
            if len(data) <= MAX_TEXT_ARTIFACT_BYTES:
                return content

            mime_type = labeled.mime_type or "text/plain; charset=utf-8"
            await self._send_upload(File(data, labeled.name or "", mime_type), labeled)

            return None

        first, stream = await peek_stream(content)
        if not isinstance(first, bytes):
            return stream

        file = StreamedFile(
            labeled.name or "", labeled.mime_type or "", require_bytes(stream)
        )
        await self._send_upload(file, labeled)

        return None

    async def _send_upload(
        self, file: UploadSource, labels: LocalLabeledContent
    ) -> None:
        try:
            upload_id = await self._link.upload(file, self.signal)
            if not self._ended:
                await self._post(
                    self._construct_artifact(encode_upload(file, labels, upload_id))
                )
        except Exception:
            if not self._ended:
                raise

    def _construct_artifact(self, chunk: ArtifactChunk) -> ArtifactEnvelope:
        return ArtifactEnvelope(
            id=create_id(),
            to=self.sender,
            task_id=self.id,
            artifact_id=chunk.artifact_id,
            kind=chunk.kind,
            name=chunk.name,
            mime_type=chunk.mime_type,
            key=chunk.key,
            chunk=chunk.chunk,
            last=chunk.last,
            upload_id=chunk.upload_id,
        )
