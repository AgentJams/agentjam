import asyncio
from collections.abc import AsyncGenerator, AsyncIterable
from contextlib import aclosing, suppress
from dataclasses import dataclass
from typing import Generic, TypeAlias, TypeVar

from agentjam._files import DiskFile, File, RemoteFile
from agentjam._utils import spawn

T = TypeVar("T")

LocalContent = str | bytes | File | DiskFile | AsyncIterable[str | bytes]
"""Content this process holds or reads itself, rather than a file another agent sent."""

Content = LocalContent | RemoteFile
"""Content an artifact or attachment can carry.

Async iterables, such as LLM text streams, stream as artifacts. A `RemoteFile` attached from a task this agent is
part of forwards without being downloaded or uploaded again, and otherwise streams on without being held in memory.
"""


@dataclass(frozen=True, slots=True)
class LabeledContent:
    """Content with metadata attached. Build one with `artifact()` or `attachment()`."""

    content: Content
    """The content to send."""
    name: str | None = None
    """The content's name, such as a file name, which takes precedence over a `File`'s."""
    mime_type: str | None = None
    """The content's MIME type, which takes precedence over a `File`'s."""
    key: str | None = None
    """A stable key of 1 to 256 characters. A later delivery with the same key replaces the artifact for requesters."""


@dataclass(frozen=True, slots=True)
class LocalLabeledContent:
    """Labeled content whose remote files were turned into the streams that forward them."""

    content: LocalContent
    name: str | None = None
    mime_type: str | None = None
    key: str | None = None


ContentSource = Content | LabeledContent
"""Content, optionally labeled with a name and MIME type."""


def unlabel(source: ContentSource) -> LocalLabeledContent:
    labeled = source if isinstance(source, LabeledContent) else LabeledContent(source)
    content = labeled.content
    if not isinstance(content, RemoteFile):
        return LocalLabeledContent(
            content, labeled.name, labeled.mime_type, labeled.key
        )

    return LocalLabeledContent(
        content.stream(),
        labeled.name if labeled.name is not None else content.name,
        labeled.mime_type if labeled.mime_type is not None else content.mime_type,
        labeled.key,
    )


@dataclass(frozen=True, slots=True)
class Fed(Generic[T]):
    piece: T


Feed: TypeAlias = Fed[T] | Exception | None
"""A piece the feeding task read, the error it failed with, or None once the stream ended."""


class StreamFeeder(Generic[T]):
    """Reads a stream from a task of its own, one piece per request, so any task can pull its pieces in turn."""

    def __init__(self, stream: AsyncIterable[T]) -> None:
        self._iterator = aiter(stream)
        self._requests: asyncio.Queue[None] = asyncio.Queue()
        self._feed: asyncio.Queue[Feed[T]] = asyncio.Queue()
        self._feeder = spawn(self._run())

    async def pieces(self) -> AsyncGenerator[T, None]:
        try:
            while True:
                self._requests.put_nowait(None)
                fed = await self._feed.get()
                if fed is None:
                    return

                if isinstance(fed, Exception):
                    raise fed

                yield fed.piece
        finally:
            self._feeder.cancel()

    async def _run(self) -> None:
        try:
            while True:
                await self._requests.get()
                fed = await anext(self._iterator, None)
                self._feed.put_nowait(None if fed is None else Fed(fed))
                if fed is None:
                    return
        except Exception as error:
            self._feed.put_nowait(error)
        finally:
            if isinstance(self._iterator, AsyncGenerator):
                with suppress(Exception):
                    await self._iterator.aclose()


async def peek_stream(
    stream: AsyncIterable[T],
) -> tuple[T | None, AsyncGenerator[T, None]]:
    """Reads a stream's first piece without losing it, so callers can tell text from bytes before reading on.

    Returns:
        The first piece, if the stream has one, and a stream of every piece from the first on.
    """
    # WARNING: sources such as PydanticAI runs hold task-bound scopes, so one task must read them throughout.
    pieces = StreamFeeder(stream).pieces()
    first = await anext(pieces, None)

    async def replay() -> AsyncGenerator[T, None]:
        async with aclosing(pieces):
            if first is None:
                return

            yield first
            async for piece in pieces:
                yield piece

    return first, replay()
