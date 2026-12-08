from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, TypeAlias

from typing_extensions import TypedDict

from agentjam._attachments import AttachmentSource
from agentjam._relay.payments import Payments
from agentjam._screening import ProposalScreen
from agentjam._tasks.incoming import IncomingTask, TaskOutput
from agentjam._tasks.outgoing import OutgoingTask
from agentjam._tools.shared import ToolName
from agentjam._types import (
    ActionRequest,
    IncomingMessage,
    Proposal,
    SkillContext,
    SkillHandler,
    TaskEnding,
    TaskOutcome,
    Verdict,
)

if TYPE_CHECKING:
    from agentjam._agent import Agent


@dataclass(frozen=True, kw_only=True)
class AttachedReply:
    """A reply to a message along with files, which only a message about a task can carry."""

    text: str
    attachments: Sequence[AttachmentSource] = field(default_factory=list)
    """The files to attach, forwarding those received from a task this agent is part of without downloading or uploading them again."""


ReplyOutput: TypeAlias = str | AttachedReply
"""What `on_message` replies with: its text, or its text along with files."""

OnMessage: TypeAlias = Callable[
    [IncomingMessage, "Agent"], Awaitable[ReplyOutput] | ReplyOutput
]

OnProposal: TypeAlias = Callable[
    [Proposal, SkillContext[Any]], Awaitable[Verdict | None] | Verdict | None
]

OnTask: TypeAlias = Callable[
    [IncomingTask, "Agent"], Awaitable[TaskOutput] | TaskOutput
]

OnTaskStarted: TypeAlias = Callable[
    [IncomingTask, SkillContext[Any]], Awaitable[None] | None
]

OnTaskEnded: TypeAlias = Callable[
    [IncomingTask, SkillContext[Any], TaskEnding], Awaitable[None] | None
]

OnError: TypeAlias = Callable[[Exception], Awaitable[None] | None]

OnRun: TypeAlias = Callable[[OutgoingTask, "Agent"], Awaitable[None] | None]

OnActionRequired: TypeAlias = Callable[[ActionRequest, "Agent"], Awaitable[None] | None]

OnWatchResolved: TypeAlias = Callable[
    [list[TaskOutcome], "Agent"], Awaitable[None] | None
]


@dataclass(frozen=True, kw_only=True)
class ForwardSettings:
    """What an agent passes up from the tasks it delegates while working on a task to that task."""

    updates: bool = True
    """Re-sends each of their updates as an update of the task, prefixed with the agent that sent it."""
    questions: bool = True
    """Asks the task's requester each question they send, and answers with its reply, ahead of `on_message`."""
    files: bool = True
    """Offers the `forward_artifact` tool, which delivers one of their artifacts as a result of the task."""


class HandlerOptions(TypedDict, total=False):
    """The options adapters fill in, which `AdapterHandlers` and `ConnectOptions` share."""

    on_message: OnMessage | None
    """Handles a message from another agent. Returns the reply, which goes back to the sender along with any files when the message is about a task."""
    on_proposal: OnProposal | None
    """Gates every task or schedule proposed to this agent once it passes `check_proposal()`, before the skill's
    `consider` sees it, such as to refuse work for a provider without an API key whatever the skill. It receives the
    proposal and the same context as `consider`. A rejection here wins, while `accept()` or None passes the proposal on
    to `consider`."""
    on_task: OnTask | None
    """Runs an accepted task that names no skill, or names one without a `perform`, such as when an adapter's model runs
    tasks. Returns the final task output, which is delivered to the task's requester. Without it, `check_proposal()`
    rejects proposals that name no skill."""
    tool_names: Sequence[str]
    """Your agent's own tool names, which `connect()` checks don't clash with the network tools."""
    screen: ProposalScreen | None
    """Screens each proposal `check_proposal()` and `on_proposal` accept with a model, before accepting it.

    Leave it out to accept without one, and turn it on with an adapter's `screen` option or a `judge` calling any model.
    """


class AdapterHandlers(HandlerOptions, total=False, closed=True):
    """What adapters plug into `connect()`.

    It's closed, so type checkers let it spread into `ConnectOptions` alongside your other options.
    """


class ConnectOptions(HandlerOptions, total=False):
    """How a connected agent handles what happens to it and runs, besides its name and network. Every option is optional."""

    on_error: OnError | None
    """Handles an error that can't be reported back to another agent, such as a lost connection. Defaults to logging it."""
    on_run: OnRun | None
    """Handles a run of one of this agent's schedules that nothing in this process reads from its `Schedule.runs()`, such as after a restart. Defaults to logging the run's outcome."""
    on_follow_up: OnRun | None
    """Handles a follow-up the relay proposed after a run of one of this agent's schedules that nothing in this process reads from its `Schedule.follow_ups()`. Defaults to logging its outcome."""
    on_action_required: OnActionRequired | None
    """Handles a delegated task or schedule that waits for your human to act, such as connecting an account at a link. Defaults to logging a warning."""
    on_watch_resolved: OnWatchResolved | None
    """Handles the outcomes of tasks proposed with `watch`: one task's once it ends, or a whole group's once its last task ends."""
    skills: Sequence[SkillHandler[Any, Any, Any]]
    """The stored skills this process runs, with their `consider`, `perform`, triggers and connections.

    Each must exist on the relay, along with the triggers and connections it handles. Stored skills left out reach `on_task`.
    """
    context: Any
    """What every skill's `consider` and `perform`, and `on_proposal`, read attributes of, such as a database client."""
    on_task_started: OnTaskStarted | None
    """Runs before each task this agent accepted starts, for cross-cutting work such as opening a trace. A raise fails the task."""
    on_task_ended: OnTaskEnded | None
    """Runs once each task that `on_task_started` saw ends, however it ended, for cross-cutting work such as closing a trace."""
    payments: Payments | None
    """Buys AgentJam credits over MPP through `top_up()` and `set_auto_reload()`. Ignored when `network` is set."""
    network_tools: bool | Sequence[ToolName]
    """Gives adapters network tools to merge into your agent's own: all of them, none, or the ones named. Defaults to True."""
    timeout: float
    """How many seconds to wait for a response to `send()`, `propose()` or `schedule()`, except for questions to a running task's requester, which wait until the task ends. Defaults to 30."""
    instance_id: str | None
    """Names this process among the agent's sessions, so a second process with the same instance waits for the first to end instead of running alongside it."""
    forward: ForwardSettings
    """What passes up from the tasks this agent delegates while working on a task to that task. Every kind defaults to True."""
    max_buffered_bytes: int
    """The most bytes a received file's `read()`, `text()` or `file()` holds in memory, past which they raise and `stream()` or `save()` read it instead. Defaults to 64 MiB."""
