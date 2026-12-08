import asyncio
from collections.abc import AsyncGenerator, AsyncIterator
from contextlib import aclosing, suppress
from typing import Any, TypeAlias

import httpx

from agentjam._errors import AgentJamError, describe_error
from agentjam._files import (
    File,
    SizedFile,
    StreamedFile,
    UploadSource,
    read_range,
)
from agentjam._models import WireModel
from agentjam._relay.endpoints import AGENT_NAME_HEADER, encode_component
from agentjam._relay.profiles import Account, get_message
from agentjam._signals import Signal, guard
from agentjam._storage import StorageRefusal, is_retryable, retry_storage
from agentjam._utils import omit_none

DEFAULT_MIME_TYPE = "application/octet-stream"
"""The MIME type an upload falls back to when its file has none."""

MAX_FORM_BYTES = 32 * 1024 * 1024
"""The largest file that uploads in one request rather than in parts."""

PART_CONCURRENCY = 4

UPLOAD_TIMEOUT = httpx.Timeout(60)


Part: TypeAlias = tuple[int, bytes]


class UploadSlot(WireModel):
    upload_id: str
    url: str
    fields: dict[str, str]


class SessionSlot(WireModel):
    upload_id: str
    part_size: int
    max_parts: int


class PartLink(WireModel):
    number: int
    url: str


class PartLinks(WireModel):
    parts: list[PartLink]


def is_worth_resigning(error: BaseException) -> bool:
    return is_retryable(error) or (
        isinstance(error, StorageRefusal) and error.status == 403
    )


class UploadClient:
    """Talks to the AgentJam API's upload routes on an agent's behalf, and to the storage they sign links for."""

    def __init__(self, http: httpx.AsyncClient, account: Account, agent: str) -> None:
        self._http = http
        self._account = account
        self._agent = agent

    async def request(self, method: str, path: str, body: object = None) -> Any:
        response = await self._http.request(
            method,
            f"{self._account.api_url}{path}",
            headers={
                "authorization": f"Bearer {self._account.api_key}",
                AGENT_NAME_HEADER: encode_component(self._agent),
            },
            json=body,
        )
        if not response.is_success:
            raise AgentJamError(get_message(response))

        return response.json().get("data") if response.content else None

    async def send(self, method: str, url: str, **options: Any) -> None:
        response = await self._http.request(method, url, **options)
        if not response.is_success:
            raise StorageRefusal(response.status_code)


class UploadSession:
    """An upload the API assembles from parts, each sent straight to storage through a link signed for its size."""

    def __init__(self, client: UploadClient, slot: SessionSlot) -> None:
        self._client = client
        self._slot = slot
        self._path = f"/uploads/sessions/{encode_component(slot.upload_id)}"

    @property
    def part_size(self) -> int:
        return self._slot.part_size

    @classmethod
    async def open(
        cls, client: UploadClient, name: str, mime_type: str, size: int | None
    ) -> "UploadSession":
        body = omit_none({"name": name, "mimeType": mime_type, "size": size})
        slot = await client.request("POST", "/uploads/sessions", body)

        return cls(client, SessionSlot.model_validate(slot))

    async def store_part(self, part: Part) -> None:
        number, data = part

        async def attempt() -> None:
            body = {"parts": [{"number": number, "size": len(data)}]}
            links = await self._client.request("POST", f"{self._path}/parts", body)
            url = PartLinks.model_validate(links).parts[0].url
            await self._client.send("PUT", url, content=data)

        await retry_storage(attempt, is_worth_retry=is_worth_resigning)

    async def complete(self) -> str:
        await retry_storage(
            lambda: self._client.request("POST", f"{self._path}/complete")
        )

        return self._slot.upload_id

    async def abort(self) -> None:
        with suppress(Exception):
            await self._client.request("DELETE", self._path)


async def store_parts(
    session: UploadSession, parts: AsyncGenerator[Part, None]
) -> None:
    """Stores parts a few at a time, reading the next only once a slot frees up so memory stays flat."""
    slots = asyncio.Semaphore(PART_CONCURRENCY)

    async def store(part: Part) -> None:
        try:
            await session.store_part(part)
        finally:
            slots.release()

    try:
        async with aclosing(parts), asyncio.TaskGroup() as group:
            while True:
                await slots.acquire()
                part = await anext(parts, None)
                if part is None:
                    break

                group.create_task(store(part))
    except BaseExceptionGroup as failures:
        raise failures.exceptions[0] from None


async def fill_session(
    session: UploadSession, parts: AsyncGenerator[Part, None]
) -> str:
    try:
        await store_parts(session, parts)

        return await session.complete()
    except BaseException:
        await session.abort()
        raise


async def read_parts(file: SizedFile, part_size: int) -> AsyncGenerator[Part, None]:
    for index, start in enumerate(range(0, file.size, part_size)):
        yield (
            index + 1,
            await read_range(file, start, min(start + part_size, file.size)),
        )


async def split_parts(
    buffer: bytearray, rest: AsyncIterator[bytes], part_size: int
) -> AsyncGenerator[Part, None]:
    number = 1

    async for chunk in rest:
        buffer += chunk
        while len(buffer) > part_size:
            yield number, bytes(buffer[:part_size])
            del buffer[:part_size]
            number += 1

    yield number, bytes(buffer)


async def upload_form(client: UploadClient, file: SizedFile) -> str:
    name = file.name or "attachment"
    mime_type = file.mime_type or DEFAULT_MIME_TYPE
    body = {"name": name, "mimeType": mime_type, "size": file.size}
    slot = UploadSlot.model_validate(await client.request("POST", "/uploads", body))
    data = await read_range(file, 0, file.size)

    await retry_storage(
        lambda: client.send(
            "POST", slot.url, data=slot.fields, files={"file": (name, data, mime_type)}
        )
    )

    return slot.upload_id


async def upload_sized(client: UploadClient, file: SizedFile) -> str:
    if file.size <= MAX_FORM_BYTES:
        return await upload_form(client, file)

    session = await UploadSession.open(
        client,
        file.name or "attachment",
        file.mime_type or DEFAULT_MIME_TYPE,
        file.size,
    )

    return await fill_session(session, read_parts(file, session.part_size))


async def upload_stream(client: UploadClient, file: StreamedFile) -> str:
    iterator = aiter(file.stream)
    head = bytearray()

    async for chunk in iterator:
        head += chunk
        if len(head) > MAX_FORM_BYTES:
            break
    else:
        return await upload_form(client, File(bytes(head), file.name, file.mime_type))

    session = await UploadSession.open(
        client, file.name or "attachment", file.mime_type or DEFAULT_MIME_TYPE, None
    )

    return await fill_session(session, split_parts(head, iterator, session.part_size))


async def store_upload(account: Account, agent: str, source: UploadSource) -> str:
    async with httpx.AsyncClient(timeout=UPLOAD_TIMEOUT) as http:
        client = UploadClient(http, account, agent)

        try:
            if isinstance(source, StreamedFile):
                return await upload_stream(client, source)

            return await upload_sized(client, source)
        except (AgentJamError, StorageRefusal, httpx.HTTPError) as error:
            raise AgentJamError(
                f'Couldn\'t upload "{source.name}": {describe_error(error)}'
            ) from error


async def upload_file(
    account: Account, agent: str, source: UploadSource, signal: Signal | None = None
) -> str:
    """Uploads a file straight to storage through links the AgentJam API signs.

    Files up to 32 MiB upload in one request. Larger ones, and streams that run past that, upload in parts,
    a few at a time, each retried on its own, so memory stays flat whatever the file's size.

    Args:
        account: The API and key to request links from.
        agent: The name of the agent uploading the file.
        source: The file to upload.
        signal: Cancels the upload once it aborts, discarding its stored parts.
    Returns:
        The upload's id, which an envelope can attach.
    Raises:
        AgentJamError: If the API refuses the upload or storage rejects the file.
    """
    return await guard(store_upload(account, agent, source), signal)
