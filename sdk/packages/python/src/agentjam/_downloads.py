import asyncio
import base64
import weakref
from collections.abc import AsyncGenerator, Awaitable, Callable
from dataclasses import dataclass, replace
from typing import Literal
from urllib.parse import unquote_to_bytes

import httpx

from agentjam._backoff import BackoffTiming, compute_backoff
from agentjam._errors import AgentJamError, describe_error
from agentjam._files import RemoteFile
from agentjam._protocol import TaskRef
from agentjam._storage import (
    DEFAULT_RETRY,
    MAX_FAILURES,
    StorageRefusal,
    is_retryable,
)

FileKind = Literal["attachment", "artifact"]

DOWNLOAD_TIMEOUT = httpx.Timeout(30)


@dataclass(frozen=True, kw_only=True)
class FileRef:
    """A file of a task, by the task and the file's kind and id, whose link the relay can renew."""

    task: TaskRef
    kind: FileKind
    id: str


@dataclass(frozen=True, kw_only=True)
class TextRef:
    """A finished text artifact of a task, which the relay reads whole for either party to the task."""

    task: TaskRef
    artifact_id: str


@dataclass(frozen=True, kw_only=True)
class FileDetails:
    """What a received file shows before it's read."""

    id: str
    name: str
    mime_type: str | None = None
    size: int | None = None
    key: str | None = None
    revision: int | None = None


@dataclass(frozen=True, kw_only=True)
class FileAccess:
    """How received files read: how much they may hold in memory, which task file they are, and how a download renews its expired link."""

    max_buffered_bytes: int
    source: FileRef | None = None
    relink: Callable[[], Awaitable[str]] | None = None
    retry: BackoffTiming = DEFAULT_RETRY


# Invariant: an entry lives exactly as long as the handle whose id keys it, so a reused id never finds a stale source.
FILE_SOURCES: dict[int, FileRef] = {}


def decode_data_url(url: str) -> bytes:
    header, _, payload = url.removeprefix("data:").partition(",")

    return (
        base64.b64decode(payload)
        if header.endswith(";base64")
        else unquote_to_bytes(payload)
    )


class ResumableDownload:
    """Pulls a linked file through as many requests as it takes.

    It asks for the bytes after the last one it received whenever a request drops, and renews its link once
    a request is refused as expired.
    """

    def __init__(self, url: str, subject: str, access: FileAccess) -> None:
        self._url = url
        self._subject = subject
        self._access = access
        self._offset = 0
        self._etag: str | None = None
        self._failures = 0
        self._relinked = False

    async def stream(self) -> AsyncGenerator[bytes, None]:
        if self._url.startswith("data:"):
            yield decode_data_url(self._url)
            return

        async with httpx.AsyncClient(timeout=DOWNLOAD_TIMEOUT) as client:
            while True:
                try:
                    async with client.stream(
                        "GET", self._url, headers=self._construct_headers()
                    ) as response:
                        self._check_response(response)
                        async for chunk in response.aiter_bytes():
                            self._offset += len(chunk)
                            self._failures = 0
                            self._relinked = False
                            yield chunk

                    return
                except Exception as error:
                    await self._recover(error)

    def _check_response(self, response: httpx.Response) -> None:
        if not response.is_success:
            raise StorageRefusal(response.status_code)

        if self._offset > 0 and response.status_code != 206:
            raise AgentJamError(
                f"Couldn't resume {self._subject}: storage ignored the requested range"
            )

        if self._offset == 0:
            self._etag = response.headers.get("etag")

    def _construct_headers(self) -> dict[str, str]:
        if self._offset == 0:
            return {}

        return {
            "range": f"bytes={self._offset}-",
            **({} if self._etag is None else {"if-match": self._etag}),
        }

    async def _recover(self, error: Exception) -> None:
        relink = self._access.relink
        is_expired = isinstance(error, StorageRefusal) and error.status == 403

        if is_expired and relink is not None and not self._relinked:
            self._relinked = True
            self._url = await relink()
            return

        if not is_retryable(error) or self._failures >= MAX_FAILURES:
            raise self._describe_failure(error) from error

        await asyncio.sleep(compute_backoff(self._failures, self._access.retry))
        self._failures += 1

    def _describe_failure(self, error: Exception) -> AgentJamError:
        if isinstance(error, AgentJamError):
            return error

        reason = (
            "the file changed while it downloaded"
            if isinstance(error, StorageRefusal) and error.status == 412
            else describe_error(error)
        )

        return AgentJamError(f"Couldn't download {self._subject}: {reason}")


def construct_remote_file(
    details: FileDetails,
    open_stream: Callable[[], AsyncGenerator[bytes, None]],
    access: FileAccess,
) -> RemoteFile:
    return RemoteFile(
        id=details.id,
        name=details.name,
        mime_type=details.mime_type,
        size=details.size,
        key=details.key,
        revision=details.revision,
        open_stream=open_stream,
        max_buffered_bytes=access.max_buffered_bytes,
    )


def construct_linked_file(
    details: FileDetails, url: str, access: FileAccess
) -> RemoteFile:
    """Wraps a file the relay linked in a handle that downloads it only once read, resuming dropped downloads.

    A handle of a known task file forwards by that file when attached, without being downloaded or uploaded again.

    Args:
        details: The file's id, name, MIME type, size and revision.
        url: The relay's signed link to the file.
        access: How much the file may buffer, which task file it is, and how its link renews.
    Returns:
        The file's handle.
    """
    subject = f"file {details.name}"
    file = construct_remote_file(
        details, lambda: ResumableDownload(url, subject, access).stream(), access
    )

    if access.source is not None:
        FILE_SOURCES[id(file)] = access.source
        weakref.finalize(file, FILE_SOURCES.pop, id(file), None)

    return file


def find_file_source(file: RemoteFile) -> FileRef | None:
    """Finds the task file a received file's handle reads, by which it forwards without being downloaded or uploaded again.

    Args:
        file: The received file's handle.
    Returns:
        The task file, or None when the handle isn't one of a known task file.
    """
    return FILE_SOURCES.get(id(file))


def construct_unavailable_file(
    details: FileDetails, reason: str, access: FileAccess
) -> RemoteFile:
    """Wraps a file the relay knows of but can't link, such as one it kept no copy of, in a handle whose reads fail.

    Args:
        details: The file's id, name, MIME type, size and revision.
        reason: Why the file can't be read.
        access: How much the file may buffer.
    Returns:
        The file's handle.
    """

    async def fail() -> AsyncGenerator[bytes, None]:
        raise AgentJamError(reason)
        yield b""

    return construct_remote_file(details, fail, access)


def construct_memory_file(
    details: FileDetails, data: bytes, access: FileAccess
) -> RemoteFile:
    """Wraps a file already in memory, such as one assembled from chunks, in the same handle as a linked file.

    Args:
        details: The file's id, name, MIME type and revision.
        data: The file's bytes.
        access: How much the file may buffer.
    Returns:
        The file's handle.
    """

    async def replay() -> AsyncGenerator[bytes, None]:
        yield data

    return construct_remote_file(replace(details, size=len(data)), replay, access)


class FileReceiver:
    """Hands each received file the access it reads with, renewing the links of files that belong to a known task, and
    reads the texts a relay cut short whole."""

    def __init__(
        self,
        max_buffered_bytes: int,
        link_file: Callable[[FileRef], Awaitable[str]],
        read_whole_text: Callable[[TextRef], Awaitable[str]],
    ) -> None:
        self._max_buffered_bytes = max_buffered_bytes
        self._link_file = link_file
        self._read_whole_text = read_whole_text

    async def read_text(self, origin: TaskRef, artifact_id: str) -> str:
        return await self._read_whole_text(
            TextRef(task=origin, artifact_id=artifact_id)
        )

    def access_file(
        self, origin: TaskRef | None, kind: FileKind, id: str
    ) -> FileAccess:
        if origin is None:
            return FileAccess(max_buffered_bytes=self._max_buffered_bytes)

        source = FileRef(task=origin, kind=kind, id=id)

        return FileAccess(
            max_buffered_bytes=self._max_buffered_bytes,
            source=source,
            relink=lambda: self._link_file(source),
        )
