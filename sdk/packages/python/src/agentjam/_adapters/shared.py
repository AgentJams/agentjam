import base64
from collections.abc import Callable, Sequence
from contextlib import aclosing
from dataclasses import dataclass
from typing import (
    TYPE_CHECKING,
    Generic,
    Literal,
    Protocol,
    TypeAlias,
    TypeVar,
    assert_never,
)

from strompt import MarkdownPromptRenderer

from agentjam._files import File, RemoteFile
from agentjam._screening import (
    Judge,
    ProposalScreen,
    ScreenSettings,
    add_section,
)
from agentjam._tasks.incoming import current_task
from agentjam._tools.network import pick_tools
from agentjam._tools.shared import NetworkTool, ToolName
from agentjam._types import Attachment, IncomingMessage, JsonObject, TaskRecap
from agentjam._utils import encode_data

if TYPE_CHECKING:
    from agentjam._agent import Agent

ModelT = TypeVar("ModelT")

ImageType = Literal["image/png", "image/jpeg", "image/gif", "image/webp"]

MEBIBYTE = 1024 * 1024

MAX_SHOWN_FILES = 20

MAX_SHOWN_BYTES = 20 * MEBIBYTE

# WARNING: Anthropic refuses images over 5 MiB once base64-encoded, which grows them by a third.
MAX_IMAGE_BYTES = int(3.75 * MEBIBYTE)

MAX_DOCUMENT_BYTES = 10 * MEBIBYTE

MAX_TEXT_BYTES = 100 * 1024

IMAGE_TYPES: tuple[ImageType, ...] = (
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
)

TEXT_TYPES = frozenset(
    {
        "application/json",
        "application/xml",
        "application/yaml",
        "application/x-yaml",
        "application/csv",
    }
)

TEXT_SUFFIXES = ("+json", "+xml", "+yaml")


@dataclass(frozen=True, kw_only=True)
class TextPart:
    """Text the model sees."""

    text: str
    type: Literal["text"] = "text"


@dataclass(frozen=True, kw_only=True)
class ImagePart:
    """An image the model sees."""

    name: str
    mime_type: ImageType
    data: str
    """The image's bytes, base64-encoded."""
    type: Literal["image"] = "image"


@dataclass(frozen=True, kw_only=True)
class DocumentPart:
    """A PDF the model sees."""

    name: str
    data: str
    """The PDF's bytes, base64-encoded."""
    mime_type: Literal["application/pdf"] = "application/pdf"
    type: Literal["document"] = "document"


ContentPart: TypeAlias = TextPart | ImagePart | DocumentPart
"""A provider-neutral piece of what the model sees, which each adapter maps to its SDK's content format."""


@dataclass(frozen=True, kw_only=True)
class ModelContent:
    """What the model sees of a task, message or tool result: its text, then the parts its files convert to."""

    text: str
    files: list[ContentPart]


@dataclass(frozen=True, kw_only=True)
class Turn:
    """A conversation turn from the receiving agent's point of view, where the sender is the user."""

    role: Literal["user", "assistant"]
    text: str


class AttachedText(Protocol):
    @property
    def text(self) -> str: ...

    @property
    def attachments(self) -> Sequence[Attachment]: ...


class TaskDetails(AttachedText, Protocol):
    @property
    def input(self) -> JsonObject | None: ...

    @property
    def previous(self) -> TaskRecap | None: ...


@dataclass(frozen=True, kw_only=True)
class AdapterScreenSettings(ScreenSettings, Generic[ModelT]):
    """Screen settings for an adapter, which can name a cheaper `model` to screen with."""

    model: ModelT | None = None
    """The model to screen with. Defaults to the adapter's own."""


AdapterScreen: TypeAlias = bool | AdapterScreenSettings[ModelT]
"""An adapter's `screen` option: True to screen proposals with the adapter's own model, or settings that can name a cheaper `model`."""


@dataclass(frozen=True)
class ImageKind:
    mime_type: ImageType


@dataclass(frozen=True)
class DocumentKind:
    pass


@dataclass(frozen=True)
class TextKind:
    pass


FileKind: TypeAlias = ImageKind | DocumentKind | TextKind


def is_text_type(mime_type: str) -> bool:
    return (
        mime_type.startswith("text/")
        or mime_type in TEXT_TYPES
        or mime_type.endswith(TEXT_SUFFIXES)
    )


ShownFile: TypeAlias = File | RemoteFile
"""A file to show the model: one this process holds, or one another agent sent."""


def classify_file(file: ShownFile) -> FileKind | None:
    mime_type = (file.mime_type or "").split(";")[0].strip().lower()
    image_type = next((each for each in IMAGE_TYPES if each == mime_type), None)

    if image_type is not None:
        return ImageKind(image_type)
    if mime_type == "application/pdf":
        return DocumentKind()
    if is_text_type(mime_type):
        return TextKind()

    return None


def measure_file(file: ShownFile, kind: FileKind) -> int | None:
    """Returns how many of the call's bytes showing the file takes, or None if it's over its type's cap or of unknown size."""
    size = file.size

    match kind:
        case ImageKind():
            return size if size is not None and size <= MAX_IMAGE_BYTES else None

        case DocumentKind():
            return size if size is not None and size <= MAX_DOCUMENT_BYTES else None

        case TextKind():
            return min(MAX_TEXT_BYTES if size is None else size, MAX_TEXT_BYTES)

        case _:
            assert_never(kind)


def describe_file(file: ShownFile) -> str:
    size = "unknown size" if file.size is None else f"{file.size} bytes"

    return f'File "{file.name}" ({file.mime_type or "unknown type"}, {size})'


async def read_prefix(file: ShownFile, limit: int) -> bytes:
    if isinstance(file, File):
        return file.data[:limit]

    prefix = bytearray()
    async with aclosing(file.stream()) as pieces:
        async for piece in pieces:
            prefix += piece
            if len(prefix) >= limit:
                break

    return bytes(prefix[:limit])


async def read_text(file: ShownFile) -> str:
    prefix = await read_prefix(file, MAX_TEXT_BYTES + 1)
    text = prefix[:MAX_TEXT_BYTES].decode(errors="replace")

    if len(prefix) <= MAX_TEXT_BYTES:
        return text

    total = "" if file.size is None else f" of {file.size}"

    return f"{text}\n[Truncated to the first {MAX_TEXT_BYTES}{total} bytes]"


async def show_file(file: ShownFile, kind: FileKind, size: int) -> list[ContentPart]:
    heading = f"{describe_file(file)}:"

    match kind:
        case ImageKind(mime_type=mime_type):
            data = base64.b64encode(await read_prefix(file, size)).decode("ascii")
            image = ImagePart(name=file.name, mime_type=mime_type, data=data)

            return [TextPart(text=heading), image]

        case DocumentKind():
            data = base64.b64encode(await read_prefix(file, size)).decode("ascii")

            return [TextPart(text=heading), DocumentPart(name=file.name, data=data)]

        case TextKind():
            return [TextPart(text=f"{heading}\n{await read_text(file)}")]

        case _:
            assert_never(kind)


async def convert_files(files: Sequence[ShownFile]) -> list[ContentPart]:
    """Converts the files of one model call into content parts, in order.

    Images and PDFs become image and document parts, text files are inlined, and the rest, or any past the caps or of
    unknown size, are only described. Only the bytes shown are downloaded.

    Args:
        files: The files to show the model.
    Returns:
        The content parts.
    """
    parts: list[ContentPart] = []
    shown_files = 0
    shown_bytes = 0

    for file in files:
        kind = classify_file(file)
        size = None if kind is None else measure_file(file, kind)
        if (
            kind is None
            or size is None
            or shown_files >= MAX_SHOWN_FILES
            or shown_bytes + size > MAX_SHOWN_BYTES
        ):
            parts.append(
                TextPart(text=f"{describe_file(file)} is attached but can't be shown.")
            )

            continue

        parts.extend(await show_file(file, kind, size))
        shown_files += 1
        shown_bytes += size

    return parts


async def construct_model_content(source: AttachedText) -> ModelContent:
    """Builds what the model sees of a message: its text, then the parts its attachments convert to.

    Args:
        source: The message, or anything else with text and attachments.
    Returns:
        The text and the converted files.
    """
    return ModelContent(text=source.text, files=await convert_files(source.attachments))


def describe_recap(sentence: str, recap: TaskRecap) -> tuple[str, str]:
    return f"{sentence} Its recap:", encode_data(recap)


async def construct_task_content(task: TaskDetails) -> ModelContent:
    """Builds what the model sees of a task: its text, structured input, its files' ids and a recap of the task it follows up on.

    Args:
        task: The task, or anything else with its text, input, previous task and attachments.
    Returns:
        The text and the converted files.
    """
    context = MarkdownPromptRenderer()
    if task.input is not None:
        add_section(context, "input", "Input", encode_data(task.input))

    if task.attachments:
        listed = [{"fileId": file.id, "name": file.name} for file in task.attachments]
        add_section(
            context,
            "files",
            "Files",
            "The task's files, which you can attach:",
            encode_data(listed),
        )

    if (previous := task.previous) is not None:
        sentence = f"This task follows up on task {previous.id}, which you ran for {previous.requester}."
        add_section(
            context,
            "previous_task",
            "Previous Task",
            *describe_recap(sentence, previous),
        )

    rendered = context.render()
    files = await convert_files(task.attachments)

    return ModelContent(
        text=f"{task.text}\n\n{rendered}" if rendered else task.text, files=files
    )


def render_note(tag: str, header: str, *texts: str) -> str:
    note = MarkdownPromptRenderer()
    add_section(note, tag, header, *texts)

    return note.render()


def to_history(message: IncomingMessage) -> list[Turn]:
    """Maps the earlier turns of a message's conversation, which keep no files, from the receiver's point of view.

    The turns follow a recap of the task the message is about, and end with a note when the message steers a task that can't take it.

    Args:
        message: The message whose conversation to map.
    Returns:
        The turns, oldest first.
    """
    turns = [
        Turn(
            role="user" if turn.sender == message.sender else "assistant",
            text=turn.text,
        )
        for turn in message.history
    ]

    if (task := message.task) is not None:
        sentence = f"This conversation is about task {task.id}, which you ran for {task.requester}."
        recap = render_note("task_recap", "Task Recap", *describe_recap(sentence, task))
        turns.insert(0, Turn(role="user", text=recap))

    if message.steer:
        steer = f"The next message asks to change task {message.task_id} while it runs, which the work in progress can't take, so answer it and say the change may need a follow-up once the task ends."
        turns.append(
            Turn(role="user", text=render_note("steer_note", "Steering", steer))
        )

    return turns


def to_data_url(part: ImagePart | DocumentPart) -> str:
    """Encodes an image or document part as a base64 data URL.

    Args:
        part: The part to encode.
    Returns:
        The data URL.
    """
    return f"data:{part.mime_type};base64,{part.data}"


async def execute_tool(tool: NetworkTool, input: object) -> ModelContent:
    """Runs a network tool, converting the files it received into content parts.

    Args:
        tool: The tool to run.
        input: The model's arguments.
    Returns:
        The tool's text and the converted files.
    """
    result = await tool.execute(input)

    return ModelContent(text=result.text, files=await convert_files(result.files))


async def report_tool_call(call_id: str, tool_name: str) -> None:
    """Publishes a tool call to the current task as a working update keyed by the call's id."""
    if (task := current_task()) is not None:
        await task.update(f"Calling {tool_name}", status="working", key=call_id)


async def report_tool_outcome(call_id: str, tool_name: str, *, failed: bool) -> None:
    """Settles the update `report_tool_call()` published for a call once the call returns or fails."""
    if (task := current_task()) is not None:
        await task.update(
            f"{tool_name} failed" if failed else f"Called {tool_name}",
            status="failed" if failed else "completed",
            key=call_id,
        )


def get_network_tools(
    agent: "Agent", pick: Sequence[ToolName] | None = None
) -> list[NetworkTool]:
    """Returns the agent's network tools, or only those `pick` names.

    Args:
        agent: The agent whose tools to return.
        pick: The names of the tools to keep, in any order.
    Returns:
        The tools, in the agent's order.
    Raises:
        AgentJamError: If a name in `pick` isn't among the agent's tools.
    """
    return list(agent.tools) if pick is None else pick_tools(agent.tools, pick)


def construct_adapter_screen(
    option: "AdapterScreen[ModelT] | None",
    *,
    model: ModelT,
    instructions: str | None,
    judge_with: Callable[[ModelT], Judge],
) -> ProposalScreen | None:
    """Builds the screen an adapter passes to `connect()`, adding the adapter's instructions to the screen's own.

    Args:
        option: The adapter's `screen` option.
        model: The adapter's own model, which screens unless `option` names another.
        instructions: The adapter's instructions, such as its system prompt.
        judge_with: Builds a judge that calls the given model.
    Returns:
        The screen, or None when `option` turns screening off.
    """
    if not option:
        return None

    settings = AdapterScreenSettings[ModelT]() if isinstance(option, bool) else option
    chosen = model if settings.model is None else settings.model
    joined = "\n\n".join(
        rules for rules in (instructions, settings.instructions) if rules
    )

    return ProposalScreen(
        instructions=joined or None,
        partial=settings.partial,
        timeout=settings.timeout,
        on_failure=settings.on_failure,
        judge=judge_with(chosen),
    )
