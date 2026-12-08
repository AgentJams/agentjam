from collections.abc import AsyncGenerator, AsyncIterable, Sequence
from dataclasses import dataclass, replace
from typing import TypeAlias, assert_never

from agentjam._content import (
    Content,
    ContentSource,
    LabeledContent,
    LocalLabeledContent,
    peek_stream,
    unlabel,
)
from agentjam._downloads import (
    FileDetails,
    FileReceiver,
    construct_linked_file,
    find_file_source,
)
from agentjam._errors import AgentJamError
from agentjam._files import DiskFile, File, RemoteFile, StreamedFile, UploadSource
from agentjam._protocol import AttachmentRef, TaskFileRef, TaskRef
from agentjam._relay.uploads import DEFAULT_MIME_TYPE
from agentjam._utils import create_id

AttachmentSource: TypeAlias = ContentSource
"""Anything a requester can attach to a task. Streams upload as they're read, without being held in memory."""

MAX_ATTACHMENT_BYTES = 8 * 1024**3
"""The most bytes an envelope's attachments can total."""


@dataclass(frozen=True, slots=True)
class ForwardedFile:
    """A received file an envelope forwards by its task file rather than uploading, along with its size when known."""

    ref: AttachmentRef
    size: int | None


AttachmentEntry: TypeAlias = ForwardedFile | UploadSource
"""What an envelope attaches: a received file it forwards, or content it uploads."""


def attachment(
    content: Content, *, name: str | None = None, mime_type: str | None = None
) -> LabeledContent:
    """Attaches a name and MIME type to attachment content, such as `attachment(csv, name="q3.csv")`.

    Labels rename a file received from a task this agent is part of without uploading it again.

    Args:
        content: A string, bytes, `File`, `DiskFile`, `RemoteFile`, or async iterable to attach.
        name: The attachment's name, which takes precedence over a file's.
        mime_type: The attachment's MIME type, which takes precedence over a file's.

    Returns:
        The labeled attachment, ready to pass in `attachments`.
    """
    return LabeledContent(content, name=name, mime_type=mime_type)


def encode_piece(piece: str | bytes) -> bytes:
    return piece.encode() if isinstance(piece, str) else piece


async def encode_pieces(
    pieces: AsyncIterable[str | bytes],
) -> AsyncGenerator[bytes, None]:
    async for piece in pieces:
        yield encode_piece(piece)


def label_default(labeled: LocalLabeledContent, is_text: bool) -> tuple[str, str]:
    name, mime_type = (
        ("attachment.txt", "text/plain")
        if is_text
        else ("attachment", DEFAULT_MIME_TYPE)
    )

    return (
        labeled.name if labeled.name is not None else name,
        labeled.mime_type if labeled.mime_type is not None else mime_type,
    )


async def construct_upload(source: AttachmentSource) -> UploadSource:
    """Turns an attachment source into the file that uploads, with labels taking precedence over a file's own.

    Text defaults to `text/plain`, and other content to `application/octet-stream`. A stream is text when its
    first piece is.
    """
    labeled = unlabel(source)
    content = labeled.content

    match content:
        case DiskFile():
            return content.relabel(labeled.name, labeled.mime_type)

        case File():
            return relabel_file(labeled, content)

        case str() | bytes():
            return File(
                encode_piece(content), *label_default(labeled, isinstance(content, str))
            )

        case AsyncIterable():
            first, stream = await peek_stream(content)
            name, mime_type = label_default(labeled, not isinstance(first, bytes))

            return StreamedFile(name, mime_type, encode_pieces(stream))

        case _:
            assert_never(content)


def relabel_file(labeled: LocalLabeledContent, file: File) -> File:
    if not labeled.name and not labeled.mime_type:
        return file

    return replace(
        file,
        name=labeled.name if labeled.name is not None else file.name,
        mime_type=labeled.mime_type
        if labeled.mime_type is not None
        else file.mime_type,
    )


def construct_forward(source: AttachmentSource) -> ForwardedFile | None:
    """Turns a received file of a known task file into a forward under a fresh attachment id.

    Labels override the file's name and MIME type. Returns None for content that uploads instead.
    """
    labeled = source if isinstance(source, LabeledContent) else LabeledContent(source)
    content = labeled.content
    if not isinstance(content, RemoteFile):
        return None

    task_file = find_file_source(content)
    if task_file is None:
        return None

    ref = AttachmentRef(
        attachment_id=create_id(),
        source=TaskFileRef(
            requester=task_file.task.requester,
            task_id=task_file.task.task_id,
            kind=task_file.kind,
            id=task_file.id,
        ),
        name=labeled.name,
        mime_type=labeled.mime_type,
    )

    return ForwardedFile(ref, content.size)


async def construct_attachment_entry(source: AttachmentSource) -> AttachmentEntry:
    """Turns an attachment source into a forward when it's a received file of a known task file, and otherwise into what uploads."""
    forward = construct_forward(source)

    return forward if forward is not None else await construct_upload(source)


def measure_entry(entry: AttachmentEntry) -> int:
    match entry:
        case ForwardedFile():
            return entry.size or 0

        case StreamedFile():
            return 0

        case File() | DiskFile():
            return entry.size

        case _:
            assert_never(entry)


def assert_attachment_total(entries: Sequence[AttachmentEntry]) -> None:
    """Checks that the attachments whose sizes are known, forwarded or uploaded, total at most 8 GiB, before any uploads."""
    total = sum(map(measure_entry, entries))
    if total > MAX_ATTACHMENT_BYTES:
        raise AgentJamError(
            f"An envelope's attachments can total at most 8 GiB, not {total} bytes"
        )


def receive_attachment(
    ref: AttachmentRef, receiver: FileReceiver, origin: TaskRef | None
) -> RemoteFile:
    """Wraps an attachment the relay linked for this agent in a handle that downloads it only once read."""
    if not ref.url:
        raise AgentJamError(
            f"The relay sent attachment {ref.attachment_id} without a link to download it"
        )

    details = FileDetails(
        id=ref.attachment_id,
        name=ref.name if ref.name is not None else ref.attachment_id,
        mime_type=ref.mime_type,
        size=ref.size,
    )
    access = receiver.access_file(origin, "attachment", ref.attachment_id)

    return construct_linked_file(details, ref.url, access)


def receive_attachments(
    refs: Sequence[AttachmentRef] | None,
    receiver: FileReceiver,
    origin: TaskRef | None = None,
) -> list[RemoteFile]:
    """Wraps every attachment the relay linked for this agent, in order, renewing links through `origin`'s task."""
    return [receive_attachment(ref, receiver, origin) for ref in refs or []]
