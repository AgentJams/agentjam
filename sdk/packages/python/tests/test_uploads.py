import asyncio
import json
import re
from collections.abc import AsyncIterator
from pathlib import Path
from typing import NamedTuple

import httpx
import pytest
import respx

from agentjam import file_at
from agentjam._errors import AgentJamError
from agentjam._files import File, StreamedFile
from agentjam._relay import uploads
from agentjam._relay.profiles import Account
from agentjam._relay.uploads import PART_CONCURRENCY, upload_file
from agentjam._signals import Signal

ACCOUNT = Account(api_url="https://api.example", api_key="key")

FORM_URL = "https://api.example/uploads"

SESSION_URL = "https://api.example/uploads/sessions"

PARTS_URL = f"{SESSION_URL}/s1/parts"

COMPLETE_URL = f"{SESSION_URL}/s1/complete"

ABORT_URL = f"{SESSION_URL}/s1"

PART_URL = r"https://bucket\.example/s1/(?P<number>\d+)"

STORAGE_URL = "https://bucket.example"

SESSION = {
    "data": {
        "uploadId": "s1",
        "partSize": 4,
        "maxParts": 10_000,
        "expiresAt": "2026-11-25T00:00:00.000Z",
    }
}


@pytest.fixture(autouse=True)
def shrink_forms(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(uploads, "MAX_FORM_BYTES", 8)
    monkeypatch.setattr("agentjam._storage.compute_backoff", lambda *_: 0)


class Bucket:
    """Signs a link per part and keeps each part it's sent, by number."""

    def __init__(self) -> None:
        self.parts: dict[int, bytes] = {}

    def sign(self, request: httpx.Request) -> httpx.Response:
        number = json.loads(request.content)["parts"][0]["number"]
        link = {"number": number, "url": f"{STORAGE_URL}/s1/{number}"}

        return httpx.Response(200, json={"data": {"parts": [link]}})

    def store(self, request: httpx.Request, number: str) -> httpx.Response:
        self.parts[int(number)] = request.content

        return httpx.Response(200)


class SessionRoutes(NamedTuple):
    opened: respx.Route
    signed: respx.Route
    completed: respx.Route
    aborted: respx.Route


def mock_session(bucket: Bucket) -> SessionRoutes:
    respx.put(url__regex=PART_URL).mock(side_effect=bucket.store)

    return SessionRoutes(
        opened=respx.post(SESSION_URL).respond(200, json=SESSION),
        signed=respx.post(PARTS_URL).mock(side_effect=bucket.sign),
        completed=respx.post(COMPLETE_URL).respond(
            200, json={"data": {"uploadId": "s1"}}
        ),
        aborted=respx.delete(ABORT_URL).respond(204),
    )


async def stream_chunks(*chunks: bytes) -> AsyncIterator[bytes]:
    for chunk in chunks:
        yield chunk


@respx.mock
async def test_uploads_a_file_on_disk_over_the_form_limit_in_parts(
    tmp_path: Path,
) -> None:
    bucket = Bucket()
    routes = mock_session(bucket)
    path = tmp_path / "notes.txt"
    path.write_bytes(b"0123456789")

    upload_id = await upload_file(ACCOUNT, "alice", file_at(path))

    assert upload_id == "s1"
    assert json.loads(routes.opened.calls[0].request.content) == {
        "name": "notes.txt",
        "mimeType": "text/plain",
        "size": 10,
    }
    assert bucket.parts == {1: b"0123", 2: b"4567", 3: b"89"}
    assert routes.completed.called


@respx.mock
async def test_uploads_a_stream_that_runs_past_the_form_limit_in_parts() -> None:
    bucket = Bucket()
    routes = mock_session(bucket)
    stream = stream_chunks(b"01234", b"56789", b"ab")

    await upload_file(ACCOUNT, "alice", StreamedFile("log.txt", "text/plain", stream))

    assert "size" not in json.loads(routes.opened.calls[0].request.content)
    assert bucket.parts == {1: b"0123", 2: b"4567", 3: b"89ab"}


@respx.mock
async def test_uploads_a_stream_that_ends_within_the_form_limit_in_one_request() -> (
    None
):
    requested = respx.post(FORM_URL).respond(
        200, json={"data": {"uploadId": "u1", "url": STORAGE_URL, "fields": {}}}
    )
    stored = respx.post(STORAGE_URL).respond(204)
    stream = stream_chunks(b"01", b"23")

    await upload_file(ACCOUNT, "alice", StreamedFile("log.txt", "text/plain", stream))

    assert json.loads(requested.calls[0].request.content)["size"] == 4
    assert b"0123" in stored.calls[0].request.content


@respx.mock
async def test_retries_a_failed_part_and_re_signs_one_whose_link_expired() -> None:
    bucket = Bucket()
    routes = mock_session(bucket)
    refusals = [httpx.Response(503), httpx.Response(403)]

    def store(request: httpx.Request, number: str) -> httpx.Response:
        if number == "1" and refusals:
            return refusals.pop(0)

        return bucket.store(request, number)

    respx.put(url__regex=PART_URL).mock(side_effect=store)

    await upload_file(ACCOUNT, "alice", File(b"0123456789", "notes.txt"))
    signings = [
        json.loads(call.request.content)["parts"][0]["number"]
        for call in routes.signed.calls
    ]

    assert bucket.parts == {1: b"0123", 2: b"4567", 3: b"89"}
    assert signings.count(1) == 3


@respx.mock
async def test_aborts_the_session_when_storage_refuses_a_part() -> None:
    routes = mock_session(Bucket())
    respx.put(url__regex=PART_URL).respond(400)

    with pytest.raises(
        AgentJamError,
        match=re.escape('Couldn\'t upload "notes.txt": storage answered with 400'),
    ):
        await upload_file(ACCOUNT, "alice", File(b"0123456789", "notes.txt"))

    assert routes.aborted.called
    assert not routes.completed.called


@respx.mock
async def test_aborts_the_session_when_its_signal_aborts() -> None:
    routes = mock_session(Bucket())
    signal = Signal()
    reason = RuntimeError("changed my mind")
    reached = asyncio.Event()

    async def hang(request: httpx.Request, number: str) -> httpx.Response:
        reached.set()
        await asyncio.Event().wait()

        return httpx.Response(200)

    respx.put(url__regex=PART_URL).mock(side_effect=hang)

    uploading = asyncio.create_task(
        upload_file(ACCOUNT, "alice", File(b"0123456789", "notes.txt"), signal)
    )
    await reached.wait()
    signal.abort(reason)

    with pytest.raises(RuntimeError) as raised:
        await uploading

    assert raised.value is reason
    assert routes.aborted.called


@respx.mock
async def test_stores_only_a_few_parts_at_once() -> None:
    bucket = Bucket()
    mock_session(bucket)
    storing = 0
    peak = 0

    async def store(request: httpx.Request, number: str) -> httpx.Response:
        nonlocal storing, peak
        storing += 1
        peak = max(peak, storing)
        await asyncio.sleep(0.01)
        storing -= 1

        return bucket.store(request, number)

    respx.put(url__regex=PART_URL).mock(side_effect=store)

    await upload_file(ACCOUNT, "alice", File(bytes(40), "zeros.bin"))

    assert len(bucket.parts) == 10
    assert peak == PART_CONCURRENCY


@respx.mock
async def test_raises_the_apis_reason_when_it_refuses_a_session() -> None:
    respx.post(SESSION_URL).respond(
        413, json={"data": {"message": "Files are capped at 5 GiB"}}
    )

    with pytest.raises(
        AgentJamError,
        match=re.escape('Couldn\'t upload "notes.txt": Files are capped at 5 GiB'),
    ):
        await upload_file(ACCOUNT, "alice", File(b"0123456789", "notes.txt"))
