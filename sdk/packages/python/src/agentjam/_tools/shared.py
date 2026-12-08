from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from datetime import datetime
from typing import Literal, Protocol, TypeAlias, assert_never, get_args
from weakref import WeakKeyDictionary

from agentjam._attachments import AttachmentSource
from agentjam._content import ContentSource, LabeledContent
from agentjam._errors import AgentJamError, TaskCanceledError, describe_error
from agentjam._files import File, RemoteFile
from agentjam._protocol import (
    ListedSchedule,
    ScheduleAmendment,
    ScheduleReport,
    TaskRef,
    TaskView,
)
from agentjam._tasks.incoming import IncomingTask, current_task
from agentjam._tasks.outgoing import OutgoingTask
from agentjam._tasks.scheduled import Schedule
from agentjam._tools.inputs import FileReference, ToolArguments, TypedField
from agentjam._types import (
    AgentCard,
    Artifact,
    Budget,
    Cron,
    Dispute,
    HistoryPage,
    JsonObject,
    JsonSchema,
    MessageReply,
    ProposalAction,
    Review,
    ReviewPage,
    ScheduleFollowUp,
    TaskPage,
    TaskRecap,
    TaskStatus,
    TaskWatch,
    TextArtifact,
    TriggerChoice,
)
from agentjam._utils import omit_none

ToolName = Literal[
    "find_agents",
    "prepare_delegates",
    "send_message",
    "delegate_task",
    "wait_for_tasks",
    "cancel_task",
    "list_tasks",
    "get_task",
    "schedule_task",
    "get_schedule",
    "list_schedules",
    "list_runs",
    "update_schedule",
    "end_schedule",
    "recall_task",
    "list_past_tasks",
    "publish_update",
    "deliver_file",
    "forward_artifact",
    "rate_agent",
    "dispute_task",
    "list_reviews",
]
"""The name of a network tool, which `network_tools` in `connect()` and the adapters' tool converters take."""

network_tool_names: tuple[ToolName, ...] = get_args(ToolName)
"""Every network tool's name, in the order agents list their tools."""


IRREVERSIBLE_HINT = "A task of a skill marked irreversible can't be canceled once its agent commits to an action it can't undo, such as a purchase, so confirm with your human before delegating one."

FOLLOW_UP_HINT = "To change or build on an ended task's result, delegate to the same agent again with follows set to its taskId, describing only what to change: the agent sees what that task asked for and produced, and the same skill reuses its input, so pass only the input fields to change, such as model, or omit input to keep it all. A skill that lists revisions runs that many follow-ups of a completed task for free."

PREPARE_HINT = "Before long work, pass the agents you'll delegate to whose skills list connections to prepare_delegates, so your human connects their accounts at the start rather than partway through."


class Peer(Protocol):
    """The slice of an agent that network tools act through."""

    @property
    def name(self) -> str: ...

    async def find(
        self, *, skill: str | None = None, query: str | None = None
    ) -> list[AgentCard]: ...

    async def send(
        self,
        to: str,
        text: str,
        *,
        conversation_id: str | None = None,
        task_id: str | None = None,
        steer: bool = False,
        attachments: Sequence[AttachmentSource] | None = None,
    ) -> MessageReply: ...

    async def propose(
        self,
        to: str,
        text: str,
        *,
        skill: str | None = None,
        input: JsonObject | None = None,
        max_price_cents: float | None = None,
        watch: TaskWatch | None = None,
        follows: str | None = None,
        subscribe: bool = True,
        attachments: Sequence[AttachmentSource] | None = None,
    ) -> OutgoingTask: ...

    async def rate(
        self, task_id: str, rating: int, text: str | None = None
    ) -> Review: ...

    async def dispute(self, task_id: str, reason: str) -> Dispute: ...

    async def reviews(
        self, name: str, *, cursor: str | None = None, limit: int | None = None
    ) -> ReviewPage: ...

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
    ) -> TaskPage: ...

    async def recall_task(self, task: TaskRef) -> TaskRecap: ...

    async def inspect_task(self, task_id: str) -> TaskView: ...

    async def inspect_schedule(self, schedule_id: str) -> ScheduleReport: ...

    async def list_schedules(self) -> list[ListedSchedule]: ...

    async def list_runs(
        self, schedule_id: str, *, cursor: str | None = None, limit: int | None = None
    ) -> HistoryPage: ...

    async def update_follow_up(
        self, schedule_id: str, then: ScheduleFollowUp | None
    ) -> ScheduleAmendment: ...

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
    ) -> Schedule: ...

    async def end_schedule(
        self, to: str, schedule_id: str, *, reason: str | None = None
    ) -> None: ...

    async def cancel_task(self, task_id: str, *, reason: str | None = None) -> None: ...


@dataclass(frozen=True, kw_only=True)
class ToolSettings:
    """How the agent behind the network tools handles delegated tasks."""

    watching: bool
    """Whether the agent has an `on_watch_resolved` handler, which delegating without waiting reports to."""
    forwarding: bool
    """Whether to offer `forward_artifact`, which delivers a delegated task's artifact as a result of the current task."""


@dataclass(frozen=True, kw_only=True)
class ToolResult:
    """What a network tool returns: text for the model, and the files the tool received."""

    text: str
    """The tool's result, or a description of what went wrong, as text that also describes `files`."""
    files: list[File | RemoteFile] = field(default_factory=list)
    """The files the tool received, such as those on a reply, to show the model where its SDK allows."""


ToolRunner: TypeAlias = Callable[[ToolArguments], Awaitable[str | ToolResult]]


@dataclass(frozen=True, kw_only=True)
class NetworkTool:
    """A network tool in an SDK-neutral shape, which adapters convert into each SDK's tool format.

    Inputs are validated at runtime, and expected failures are returned as text for the model.
    """

    name: str
    """The tool's name, as the model calls it."""
    description: str
    """What the tool does, shown to the model."""
    input_schema: JsonSchema
    """The JSON Schema of the tool's arguments, where every field is required and optional ones are nullable."""
    run: ToolRunner = field(repr=False)
    """Runs the tool with the model's arguments."""

    async def execute(self, input: object) -> ToolResult:
        """Runs the tool with the model's arguments.

        Cancelling the call cancels the tasks it delegated and still waits on.

        Args:
            input: The model's arguments, validated against `input_schema` at runtime.
        Returns:
            The tool's result, or a description of what went wrong, as text, and the files it received.
        Raises:
            Exception: Any error other than an `AgentJamError`.
        """
        arguments = input if isinstance(input, dict) else {}

        try:
            output = await self.run(arguments)
        except AgentJamError as error:
            return ToolResult(text=f"Error: {error}")

        return ToolResult(text=output) if isinstance(output, str) else output


def summarize_artifact(received: TextArtifact | RemoteFile) -> JsonObject:
    match received:
        case TextArtifact():
            return omit_none(
                {
                    "id": received.id,
                    "type": "text",
                    "name": received.name,
                    "mimeType": received.mime_type,
                    "text": received.text,
                }
            )

        case RemoteFile():
            return omit_none(
                {
                    "id": received.id,
                    "type": "file",
                    "name": received.name,
                    "mimeType": received.mime_type,
                    "size": received.size,
                }
            )

        case _:
            assert_never(received)


def summarize_actions(actions: Sequence[ProposalAction]) -> list[JsonObject]:
    return [
        omit_none(
            {
                "provider": action.provider,
                "url": action.url,
                "reason": action.reason or None,
                "agent": action.origin.executor if action.origin else None,
            }
        )
        for action in actions
    ]


ATTACHMENTS_FIELD = TypedField(
    "array",
    "Files to send, at most 10, from those you received while working on the current task: the files it came with, the results of tasks you delegated, and the files on replies about tasks",
    fields={"fileId": "The file's id"},
    optional={
        "taskId": "The taskId of the task that returned the file, or that the reply carrying it was about. Omit it for a file the current task came with"
    },
)


def construct_source(received: Artifact) -> ContentSource:
    match received:
        case TextArtifact():
            return LabeledContent(
                received.text, name=received.name, mime_type=received.mime_type
            )

        case RemoteFile():
            return received

        case _:
            assert_never(received)


class ArtifactShelf:
    """Keeps the artifacts the tasks delegated as part of each task returned, and the files on replies about tasks, for as long as that task lives, so it can forward or attach them."""

    def __init__(self) -> None:
        self._received: WeakKeyDictionary[IncomingTask, dict[str, Artifact]] = (
            WeakKeyDictionary()
        )

    def summarize_artifacts(
        self, task_id: str | None, artifacts: Sequence[Artifact]
    ) -> list[JsonObject]:
        """Summarizes the files a task returned or a reply about it carried for the model, keeping them for the current task."""
        if (task := current_task()) is not None and task_id is not None:
            kept = self._received.setdefault(task, {})
            kept.update(
                {f"{task_id}/{received.id}": received for received in artifacts}
            )

        return [summarize_artifact(received) for received in artifacts]

    def find_artifact(
        self, task: IncomingTask, task_id: str, artifact_id: str
    ) -> Artifact | None:
        return self._received.get(task, {}).get(f"{task_id}/{artifact_id}")

    def find_attachments(
        self, references: Sequence[FileReference] | None
    ) -> list[ContentSource] | None:
        """Finds the files the model names among those received while working on the current task, ready to attach."""
        if not references:
            return None

        task = current_task()
        if task is None:
            raise AgentJamError(
                "No task is in progress, so there are no files to attach"
            )

        return [self._find_attachment(task, reference) for reference in references]

    def _find_attachment(
        self, task: IncomingTask, reference: FileReference
    ) -> ContentSource:
        file_id, task_id = reference.file_id, reference.task_id
        received: Artifact | None = (
            next((file for file in task.attachments if file.id == file_id), None)
            if task_id is None
            else self.find_artifact(task, task_id, file_id)
        )

        if received is not None:
            return construct_source(received)

        if task_id is None:
            raise AgentJamError(f'The current task came with no file "{file_id}"')

        raise AgentJamError(
            f'Task "{task_id}" returned no file "{file_id}" while you worked on the current task'
        )


async def settle_task(task: OutgoingTask, shelf: ArtifactShelf) -> JsonObject:
    """Waits for a delegated task to end, describing its result, or why it failed or was canceled."""
    try:
        artifacts = await task.result()
        output = await task.get_output()
    except TaskCanceledError as error:
        return omit_none(
            {
                "taskId": task.id,
                "status": "canceled",
                "code": error.code,
                "error": str(error),
            }
        )
    except Exception as error:
        return {
            "taskId": task.id,
            "status": "failed",
            "error": describe_error(error),
        }

    return omit_none(
        {
            "taskId": task.id,
            "status": "completed",
            "output": output,
            "artifacts": shelf.summarize_artifacts(task.id, artifacts),
        }
    )
