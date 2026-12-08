import asyncio
import mimetypes
import os
from collections.abc import AsyncGenerator, AsyncIterable, Callable
from contextlib import aclosing
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Literal, Self, TypeAlias

from agentjam._base_error import AgentJamError

DEFAULT_MAX_BUFFERED_BYTES = 64 * 1024 * 1024


@dataclass(frozen=True, slots=True)
class File:
    """A file's bytes along with its name and MIME type, such as an artifact or attachment."""

    data: bytes
    """The file's content."""
    name: str = ""
    """The file's name, such as `report.csv`."""
    mime_type: str = ""
    """The file's MIME type, such as `text/csv`, or empty when unknown."""

    @property
    def size(self) -> int:
        """The file's size in bytes."""
        return len(self.data)

    def text(self) -> str:
        """Decodes the file's content as UTF-8.

        Returns:
            The file's text.
        """
        return self.data.decode()

    @classmethod
    def from_path(
        cls,
        path: str | Path,
        *,
        name: str | None = None,
        mime_type: str | None = None,
    ) -> Self:
        """Reads a whole file from disk into memory, guessing its MIME type from its extension.

        Send large files with `file_at()` instead, which reads them a range at a time.

        Args:
            path: Where the file is.
            name: The file's name. Defaults to the path's last part.
            mime_type: The file's MIME type. Defaults to a guess from its extension.
        Returns:
            The file with its content read.
        """
        path = Path(path)

        return cls(path.read_bytes(), *label_path(path, name, mime_type))


@dataclass(frozen=True, slots=True)
class DiskFile:
    """A file on disk that reads a range at a time as it uploads, so sending one of any size keeps memory flat.

    Open one with `file_at()`.
    """

    path: Path
    """Where the file is."""
    name: str
    """The file's name."""
    mime_type: str
    """The file's MIME type, or empty when unknown."""
    size: int
    """The file's size in bytes when it was opened."""
    modified_at: int
    """When the file was last modified as it was opened, in nanoseconds since the epoch."""

    async def read_range(self, start: int, end: int) -> bytes:
        """Reads the bytes from `start` up to `end`.

        Raises:
            AgentJamError: If the file changed since it was opened.
        """
        return await asyncio.to_thread(self._read_range, start, end)

    def relabel(self, name: str | None, mime_type: str | None) -> "DiskFile":
        return replace(
            self,
            name=name if name is not None else self.name,
            mime_type=mime_type if mime_type is not None else self.mime_type,
        )

    def _read_range(self, start: int, end: int) -> bytes:
        with self.path.open("rb") as handle:
            status = os.fstat(handle.fileno())
            if status.st_size != self.size or status.st_mtime_ns != self.modified_at:
                raise AgentJamError(f"File {self.name} changed after it was opened")

            handle.seek(start)

            return handle.read(end - start)


def label_path(path: Path, name: str | None, mime_type: str | None) -> tuple[str, str]:
    guessed, _ = mimetypes.guess_type(path.name)

    return (
        name if name is not None else path.name,
        mime_type if mime_type is not None else guessed or "",
    )


def file_at(
    path: str | Path, *, name: str | None = None, mime_type: str | None = None
) -> DiskFile:
    """Opens a file on disk to attach or deliver without reading it into memory, guessing its MIME type from its extension.

    Args:
        path: Where the file is.
        name: The file's name. Defaults to the path's last part.
        mime_type: The file's MIME type. Defaults to a guess from its extension.
    Returns:
        The file, which reads from disk as it uploads.
    Raises:
        OSError: If there's no file at `path`.
    """
    path = Path(path)
    status = path.stat()

    return DiskFile(
        path, *label_path(path, name, mime_type), status.st_size, status.st_mtime_ns
    )


@dataclass(frozen=True, slots=True)
class StreamedFile:
    """A file of unknown length, which reads from its stream as it uploads."""

    name: str
    mime_type: str
    stream: AsyncIterable[bytes]


SizedFile: TypeAlias = File | DiskFile

UploadSource: TypeAlias = File | DiskFile | StreamedFile
"""A file to upload: in memory, on disk, or streamed."""


async def read_range(file: SizedFile, start: int, end: int) -> bytes:
    if isinstance(file, File):
        return file.data[start:end]

    return await file.read_range(start, end)


def describe_oversized(subject: str, max_bytes: int) -> AgentJamError:
    return AgentJamError(
        f"Can't read {subject} into memory, since it's over the {max_bytes}-byte max_buffered_bytes. Read it with stream() or save() instead"
    )


@dataclass(frozen=True, kw_only=True)
class RemoteFile:
    """A file another agent sent, which downloads only once read.

    Read large files with `stream()` or `save()`, since `read()`, `text()` and `file()` hold the whole file
    in memory and refuse files over `max_buffered_bytes`.
    """

    id: str
    """The file's unique id within its task."""
    name: str
    """The file's name."""
    mime_type: str | None = None
    """The file's MIME type."""
    size: int | None = None
    """The file's size in bytes, when the relay knows it."""
    key: str | None = None
    """The stable key the executor delivered the file under, if any."""
    revision: int | None = None
    """The key's revision within the task, from 1, when the relay numbers them."""
    type: Literal["file"] = "file"
    open_stream: Callable[[], AsyncGenerator[bytes, None]] = field(
        repr=False, compare=False
    )
    """Starts a download of the file's bytes."""
    max_buffered_bytes: int = field(
        default=DEFAULT_MAX_BUFFERED_BYTES, repr=False, compare=False
    )
    """The most bytes `read()`, `text()` and `file()` hold in memory."""

    def stream(self) -> AsyncGenerator[bytes, None]:
        """Streams the file's bytes, resuming a dropped download where it stopped. Each call downloads the file again.

        Returns:
            The file's bytes, in order.
        """
        return self.open_stream()

    async def save(self, path: str | Path) -> None:
        """Downloads the file to `path`, overwriting what's there and deleting the partial file if the download fails.

        Args:
            path: Where to write the file.
        Raises:
            AgentJamError: If the download fails.
        """
        path = Path(path)

        handle = await asyncio.to_thread(path.open, "wb")

        try:
            with handle:
                async with aclosing(self.stream()) as chunks:
                    async for chunk in chunks:
                        await asyncio.to_thread(handle.write, chunk)
        except BaseException:
            path.unlink(missing_ok=True)
            raise

    async def read(self) -> bytes:
        """Downloads the whole file into memory.

        Returns:
            The file's bytes.
        Raises:
            AgentJamError: If the file is over `max_buffered_bytes`, or the download fails.
        """
        subject = f"file {self.name}"
        limit = self.max_buffered_bytes
        if (self.size or 0) > limit:
            raise describe_oversized(subject, limit)

        buffer = bytearray()
        async with aclosing(self.stream()) as chunks:
            async for chunk in chunks:
                if len(buffer) + len(chunk) > limit:
                    raise describe_oversized(subject, limit)

                buffer += chunk

        return bytes(buffer)

    async def text(self) -> str:
        """Downloads the whole file into memory and decodes it as UTF-8.

        Returns:
            The file's text.
        Raises:
            AgentJamError: If the file is over `max_buffered_bytes`, or the download fails.
        """
        return (await self.read()).decode()

    async def file(self) -> File:
        """Downloads the whole file into memory, with its name and MIME type.

        Returns:
            The file.
        Raises:
            AgentJamError: If the file is over `max_buffered_bytes`, or the download fails.
        """
        return File(await self.read(), self.name, self.mime_type or "")
