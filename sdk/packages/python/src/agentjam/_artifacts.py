import asyncio
from bisect import bisect_right
from collections.abc import (
    AsyncGenerator,
    AsyncIterable,
    Callable,
    Iterable,
    Iterator,
)
from contextlib import aclosing, suppress
from dataclasses import dataclass
from typing import Literal, TypeAlias

import httpx

from agentjam._content import (
    Content,
    ContentSource,
    LabeledContent,
    LocalLabeledContent,
)
from agentjam._downloads import (
    FileDetails,
    FileReceiver,
    construct_linked_file,
    decode_data_url,
)
from agentjam._errors import AgentJamError, describe_error
from agentjam._files import UploadSource
from agentjam._protocol import ArtifactEnvelope, TaskRef
from agentjam._types import (
    Artifact,
    ArtifactEvent,
    DeltaEvent,
    TaskEvent,
    TextArtifact,
)
from agentjam._utils import create_id, encode_json, spawn

ArtifactSource: TypeAlias = ContentSource
"""Anything a task can deliver or return as an artifact."""

ArtifactKind = Literal["text", "file"]

Piece: TypeAlias = str | bytes

MAX_FRAME_BYTES = 1024 * 1024

# WARNING: text is measured once escaped, so half a frame leaves room for the envelope.
CHUNK_BYTES = MAX_FRAME_BYTES // 2

STREAM_FLUSH = 0.1

MAX_ARTIFACT_NAME_BYTES = 1024

MAX_ARTIFACT_KEY_LENGTH = 256

MAX_TEXT_ARTIFACT_BYTES = 4 * 1024 * 1024


@dataclass(frozen=True, kw_only=True)
class ArtifactChunk:
    """A piece of an artifact as a `task.artifact` envelope carries it, leaving out the envelope's routing."""

    artifact_id: str
    kind: ArtifactKind
    name: str | None = None
    mime_type: str | None = None
    key: str | None = None
    chunk: str
    last: bool
    upload_id: str | None = None


@dataclass(frozen=True, kw_only=True)
class Labels:
    name: str | None = None
    mime_type: str | None = None
    key: str | None = None

    def construct_chunk(
        self,
        artifact_id: str,
        kind: ArtifactKind,
        text: str,
        *,
        last: bool,
        upload_id: str | None = None,
    ) -> ArtifactChunk:
        return ArtifactChunk(
            artifact_id=artifact_id,
            kind=kind,
            name=self.name,
            mime_type=self.mime_type,
            key=self.key,
            chunk=text,
            last=last,
            upload_id=upload_id,
        )


@dataclass(frozen=True, slots=True)
class Batch:
    pieces: list[Piece]
    final: bool


def artifact(
    content: Content,
    *,
    name: str | None = None,
    mime_type: str | None = None,
    key: str | None = None,
) -> LabeledContent:
    """Attaches a name, MIME type and optional stable key to artifact content, such as `artifact(stream, name="a.md")`.

    A later delivery under the same `key` replaces the artifact for requesters.

    Args:
        content: A string, bytes, `File`, `DiskFile`, `RemoteFile`, or async iterable to send.
        name: The artifact's name, which takes precedence over a file's.
        mime_type: The artifact's MIME type, which takes precedence over a file's.
        key: A stable key of 1 to 256 characters.

    Returns:
        The labeled artifact, ready to return or deliver from a task.
    """
    return LabeledContent(content, name=name, mime_type=mime_type, key=key)


def assert_artifact_key(key: object) -> None:
    """Checks that an artifact's key, if it has one, is a string of 1 to 256 characters."""
    if key is None or (
        isinstance(key, str) and 0 < len(key) <= MAX_ARTIFACT_KEY_LENGTH
    ):
        return

    given = (
        f"a string of {len(key)} characters"
        if isinstance(key, str)
        else f"a {type(key).__name__}"
    )

    raise AgentJamError(
        f"An artifact's key must be a non-empty string of at most {MAX_ARTIFACT_KEY_LENGTH} characters, not {given}"
    )


def truncate_name(name: str) -> str:
    return name.encode()[:MAX_ARTIFACT_NAME_BYTES].decode(errors="ignore")


def construct_labels(
    name: str | None, mime_type: str | None, key: str | None = None
) -> Labels:
    return Labels(
        name=truncate_name(name) if name else None,
        mime_type=mime_type or None,
        key=key,
    )


def construct_file_labels(labeled: LocalLabeledContent, file: UploadSource) -> Labels:
    return construct_labels(
        labeled.name if labeled.name is not None else file.name,
        labeled.mime_type if labeled.mime_type is not None else file.mime_type,
        labeled.key,
    )


async def fetch_url(url: str) -> httpx.Response:
    if url.startswith("data:"):
        return httpx.Response(200, content=decode_data_url(url))

    async with httpx.AsyncClient() as client:
        return await client.get(url)


async def download_text(url: str, subject: str) -> str:
    """Downloads text from a link the relay signed, or a `data:` URL."""
    try:
        response = await fetch_url(url)
    except (httpx.HTTPError, ValueError) as error:
        raise AgentJamError(
            f"Couldn't download {subject}: {describe_error(error)}"
        ) from error

    if not response.is_success:
        raise AgentJamError(
            f"Couldn't download {subject}: {response.status_code} {response.reason_phrase}"
        )

    return response.content.decode(errors="replace")


async def require_bytes(
    stream: AsyncIterable[Piece],
) -> AsyncGenerator[bytes, None]:
    async for piece in stream:
        if isinstance(piece, str):
            raise AgentJamError("An artifact stream can't mix text and bytes")

        yield piece


def join_text(pieces: list[Piece]) -> str:
    texts = [piece for piece in pieces if isinstance(piece, str)]
    if len(texts) < len(pieces):
        raise AgentJamError("An artifact stream can't mix text and bytes")

    return "".join(texts)


def describe_file(envelope: ArtifactEnvelope) -> FileDetails:
    return FileDetails(
        id=envelope.artifact_id,
        name=envelope.name if envelope.name is not None else envelope.artifact_id,
        mime_type=envelope.mime_type or None,
        size=envelope.size,
        key=envelope.key,
        revision=envelope.revision,
    )


def assemble_text(envelope: ArtifactEnvelope, text: str) -> TextArtifact:
    labels = construct_labels(envelope.name, envelope.mime_type)

    return TextArtifact(
        id=envelope.artifact_id,
        text=text,
        name=labels.name,
        mime_type=labels.mime_type,
        key=envelope.key,
        revision=envelope.revision,
    )


def measure_escaped(text: str) -> int:
    return len(encode_json(text).encode()) - 2


def find_slice_end(text: str, start: int) -> int:
    """Returns where the longest slice of `text` from `start` that fits in a chunk ends."""
    ends = range(start + 1, min(len(text), start + CHUNK_BYTES) + 1)
    fitting = bisect_right(
        ends, CHUNK_BYTES, key=lambda end: measure_escaped(text[start:end])
    )

    return ends[fitting - 1]


def split_text(text: str) -> Iterator[str]:
    start = 0
    while start < len(text):
        end = find_slice_end(text, start)
        yield text[start:end]
        start = end


def split(text: str) -> Iterable[str]:
    if measure_escaped(text) <= CHUNK_BYTES:
        return [text] if text else []

    return split_text(text)


def encode_text(artifact_id: str, text: str, labels: Labels) -> Iterator[ArtifactChunk]:
    slices = list(split(text)) if text else [""]

    for index, piece in enumerate(slices):
        yield labels.construct_chunk(
            artifact_id, "text", piece, last=index == len(slices) - 1
        )


class Backlog:
    """Counts the pieces a stream read from its source and sent on, so callers can wait for what it read to be sent."""

    def __init__(self) -> None:
        self._read = 0
        self._sent = 0
        self._waiters: list[tuple[int, asyncio.Future[None]]] = []

    def record_read(self) -> None:
        self._read += 1

    def record_sent(self, count: int) -> None:
        self._sent += count
        self._release(lambda target: target <= self._sent)

    def wait_for_sent(self) -> asyncio.Future[None]:
        """Resolves once every piece read before this call has been sent, or the stream has closed."""
        future = asyncio.get_running_loop().create_future()
        if self._sent >= self._read:
            future.set_result(None)
        else:
            self._waiters.append((self._read, future))

        return future

    def close(self) -> None:
        self._release(lambda _: True)

    def _release(self, is_sent: Callable[[int], bool]) -> None:
        released = [future for target, future in self._waiters if is_sent(target)]
        self._waiters = [
            (target, future) for target, future in self._waiters if not is_sent(target)
        ]

        for future in released:
            if not future.done():
                future.set_result(None)


class ReadAhead:
    """Reads a stream ahead of its consumer, batching what arrives within a flush window or while `limit` bytes wait.

    A batch is final when the stream had ended without failing by the time it was yielded.
    """

    def __init__(
        self, stream: AsyncIterable[Piece], limit: int, backlog: Backlog
    ) -> None:
        self._stream = stream
        self._limit = limit
        self._backlog = backlog
        self._buffered: list[Piece] = []
        self._size = 0
        self._ended = False
        self._failure: Exception | None = None
        self._arrived = asyncio.Event()
        self._drained = asyncio.Event()
        self._flush_at = 0.0

    async def batches(self) -> AsyncGenerator[Batch, None]:
        loop = asyncio.get_running_loop()
        pump = spawn(self._pump())

        try:
            while True:
                while self._is_held(loop.time()):
                    await self._wait_for_arrival(self._flush_at - loop.time())

                if self._buffered:
                    pieces, self._buffered, self._size = self._buffered, [], 0
                    self._drained.set()
                    self._drained = asyncio.Event()
                    self._flush_at = loop.time() + STREAM_FLUSH
                    yield Batch(pieces, final=self._ended and self._failure is None)
                    # WARNING: the consumer only resumes this generator once it has sent every chunk of these pieces.
                    self._backlog.record_sent(len(pieces))
                    continue

                if self._failure is not None:
                    raise self._failure

                if self._ended:
                    return

                await self._wait_for_arrival(None)
        finally:
            # WARNING: a pending read holds the source open, so stopping must not wait for that read to settle.
            if not self._ended:
                pump.cancel()

    def _is_held(self, now: float) -> bool:
        return (
            len(self._buffered) > 0
            and not self._ended
            and self._size < self._limit
            and now < self._flush_at
        )

    async def _wait_for_arrival(self, delay: float | None) -> None:
        with suppress(TimeoutError):
            async with asyncio.timeout(delay):
                await self._arrived.wait()

        self._arrived.clear()

    async def _pump(self) -> None:
        iterator = aiter(self._stream)

        try:
            async for piece in iterator:
                self._buffered.append(piece)
                self._size += len(piece)
                self._backlog.record_read()
                self._arrived.set()
                # WARNING: a source whose pieces are all ready never suspends, so yielding here lets its first piece go out alone.
                await asyncio.sleep(0)
                if self._size >= self._limit:
                    await self._drained.wait()
        except Exception as error:
            self._failure = error
        finally:
            self._ended = True
            self._arrived.set()
            if isinstance(iterator, AsyncGenerator):
                with suppress(Exception):
                    await iterator.aclose()


async def encode_stream(
    artifact_id: str,
    stream: AsyncIterable[Piece],
    labels: Labels,
    backlog: Backlog,
) -> AsyncGenerator[ArtifactChunk, None]:
    finished = False

    async with aclosing(ReadAhead(stream, CHUNK_BYTES, backlog).batches()) as batches:
        async for batch in batches:
            slices = list(split(join_text(batch.pieces)))
            finished = batch.final and len(slices) > 0

            for index, piece in enumerate(slices):
                yield labels.construct_chunk(
                    artifact_id,
                    "text",
                    piece,
                    last=finished and index == len(slices) - 1,
                )

    if finished:
        return

    yield labels.construct_chunk(artifact_id, "text", "", last=True)


async def encode(
    text: str | AsyncIterable[Piece],
    *,
    name: str | None = None,
    mime_type: str | None = None,
    key: str | None = None,
    backlog: Backlog | None = None,
) -> AsyncGenerator[ArtifactChunk, None]:
    """Splits text into wire chunks that each fit in a transport frame.

    A string is sliced into chunks, the last of them final. A stream sends what arrives within a flush window or
    while its previous chunk is sent as one, and its last chunk is final when the stream ended before it was
    sent, else an empty final chunk follows. Text never splits inside a character.
    """
    artifact_id = create_id()
    labels = construct_labels(name, mime_type, key)

    if isinstance(text, str):
        for chunk in encode_text(artifact_id, text, labels):
            yield chunk

        return

    streamed = encode_stream(artifact_id, text, labels, backlog or Backlog())
    async with aclosing(streamed) as chunks:
        async for chunk in chunks:
            yield chunk


def encode_upload(
    file: UploadSource, labeled: LocalLabeledContent, upload_id: str
) -> ArtifactChunk:
    """Describes a file artifact by the upload holding it, in one empty last chunk the relay links to the file."""
    return construct_file_labels(labeled, file).construct_chunk(
        create_id(), "file", "", last=True, upload_id=upload_id
    )


class ArtifactAssembler:
    """Rebuilds artifacts from their wire chunks, turning each chunk into requester-facing events.

    Text arrives in chunks, while a file arrives as one envelope whose `url` links to the stored file.
    """

    def __init__(self, receiver: FileReceiver, origin: TaskRef | None) -> None:
        self._receiver = receiver
        self._origin = origin
        self._partials: dict[str, list[str]] = {}

    async def add(self, envelope: ArtifactEnvelope) -> list[TaskEvent]:
        artifact_id = envelope.artifact_id
        if envelope.url:
            self._partials.pop(artifact_id, None)
            linked = await self._assemble_linked(envelope, envelope.url)

            return [ArtifactEvent(artifact=linked)]

        if envelope.kind == "file":
            raise AgentJamError(
                f"File artifact {artifact_id} arrived without a link to the stored file"
            )

        piece = envelope.chunk
        pieces = self._partials.get(artifact_id, [])
        streamed = not envelope.last or len(pieces) > 0
        events: list[TaskEvent] = (
            [DeltaEvent(artifact_id=artifact_id, chunk=piece, key=envelope.key)]
            if streamed and piece
            else []
        )

        pieces.append(piece)
        if not envelope.last:
            self._partials[artifact_id] = pieces

            return events

        self._partials.pop(artifact_id, None)

        text = assemble_text(envelope, "".join(pieces))

        return [*events, ArtifactEvent(artifact=text)]

    async def _assemble_linked(self, envelope: ArtifactEnvelope, url: str) -> Artifact:
        if envelope.kind == "text":
            text = await download_text(url, f"artifact {envelope.artifact_id}")

            return assemble_text(envelope, text)

        access = self._receiver.access_file(
            self._origin, "artifact", envelope.artifact_id
        )

        return construct_linked_file(describe_file(envelope), url, access)
