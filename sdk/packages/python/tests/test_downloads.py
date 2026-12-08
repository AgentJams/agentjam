import gc
import re
from collections.abc import AsyncIterator
from dataclasses import replace
from pathlib import Path

import httpx
import pytest
import respx

from agentjam._backoff import BackoffTiming
from agentjam._downloads import (
    FILE_SOURCES,
    FileAccess,
    FileDetails,
    FileReceiver,
    FileRef,
    TextRef,
    construct_linked_file,
    construct_memory_file,
    construct_unavailable_file,
    find_file_source,
)
from agentjam._errors import AgentJamError
from agentjam._files import RemoteFile
from agentjam._protocol import TaskRef
from agentjam._relay.endpoints import AGENT_NAME_HEADER
from agentjam._relay.links import request_artifact_text, request_file_link
from agentjam._relay.profiles import Account
from tests.files import refuse_link, refuse_text

URL = "https://blobs.example/report.csv"

RENEWED_URL = "https://blobs.example/renewed/report.csv"

DETAILS = FileDetails(id="r1", name="report.csv", mime_type="text/csv", size=6)

INSTANT_RETRY = BackoffTiming(delay=0, max_delay=0)

ACCOUNT = Account(api_url="https://api.example", api_key="key")

ATTACHMENT = FileRef(
    task=TaskRef(requester="alice", task_id="t/1"), kind="attachment", id="a1"
)

LINK_URL = "https://api.example/files/tasks/alice/t%2F1/attachments/a1"

PLAN = TextRef(task=TaskRef(requester="alice/home", task_id="t1"), artifact_id="a1")

TEXT_URL = "https://api.example/files/tasks/alice%2Fhome/t1/artifacts/a1/text"


class DroppingStream(httpx.AsyncByteStream):
    """A response body that sends `sent` and then drops the connection."""

    def __init__(self, sent: bytes) -> None:
        self._sent = sent

    async def __aiter__(self) -> AsyncIterator[bytes]:
        yield self._sent
        raise httpx.ReadError("connection dropped")


def link_file(
    *,
    max_buffered_bytes: int = 1024,
    size: int | None = 6,
    relink_to: str | None = None,
) -> RemoteFile:
    async def relink() -> str:
        assert relink_to is not None

        return relink_to

    access = FileAccess(
        max_buffered_bytes=max_buffered_bytes,
        relink=None if relink_to is None else relink,
        retry=INSTANT_RETRY,
    )
    details = FileDetails(id="r1", name="report.csv", mime_type="text/csv", size=size)

    return construct_linked_file(details, URL, access)


@respx.mock
async def test_resumes_a_dropped_download_from_the_byte_after_the_last_it_received() -> (
    None
):
    route = respx.get(URL).mock(
        side_effect=[
            httpx.Response(
                200, headers={"etag": '"v1"'}, stream=DroppingStream(b"a,b")
            ),
            httpx.Response(206, content=b"\n1,2"),
        ]
    )

    data = await link_file().read()

    assert data == b"a,b\n1,2"
    assert route.calls[1].request.headers["range"] == "bytes=3-"
    assert route.calls[1].request.headers["if-match"] == '"v1"'


@respx.mock
async def test_refuses_to_resume_when_storage_ignores_the_requested_range() -> None:
    respx.get(URL).mock(
        side_effect=[
            httpx.Response(200, stream=DroppingStream(b"a,b")),
            httpx.Response(200, content=b"a,b\n1,2"),
        ]
    )

    with pytest.raises(
        AgentJamError, match=r"Couldn't resume file report\.csv: storage ignored"
    ):
        await link_file().read()


@respx.mock
async def test_renews_an_expired_link_once_and_downloads_from_the_new_one() -> None:
    respx.get(URL).respond(403)
    renewed = respx.get(RENEWED_URL).respond(200, content=b"a,b")

    assert await link_file(relink_to=RENEWED_URL).read() == b"a,b"
    assert renewed.called


@respx.mock
async def test_reports_a_file_that_changed_while_it_downloaded() -> None:
    respx.get(URL).mock(
        side_effect=[
            httpx.Response(
                200, headers={"etag": '"v1"'}, stream=DroppingStream(b"a,b")
            ),
            httpx.Response(412),
        ]
    )

    with pytest.raises(AgentJamError, match="the file changed while it downloaded"):
        await link_file().read()


@respx.mock
async def test_gives_up_once_too_many_attempts_in_a_row_fail() -> None:
    route = respx.get(URL).mock(side_effect=httpx.ConnectError("offline"))

    with pytest.raises(
        AgentJamError, match=r"^Couldn't download file report\.csv: offline$"
    ):
        await link_file().read()

    assert route.call_count == 6


@respx.mock
async def test_refuses_to_read_a_file_over_max_buffered_bytes_before_downloading_it() -> (
    None
):
    route = respx.get(URL).respond(200, content=b"a,b\n1,2")

    with pytest.raises(AgentJamError, match=re.escape("over the 4-byte max_buffered")):
        await link_file(max_buffered_bytes=4).read()

    assert not route.called


@respx.mock
async def test_stops_reading_a_file_of_unknown_size_once_it_passes_max_buffered_bytes() -> (
    None
):
    respx.get(URL).respond(200, content=b"a,b\n1,2")
    file = link_file(max_buffered_bytes=4, size=None)

    with pytest.raises(AgentJamError, match="Read it with stream\\(\\) or save\\(\\)"):
        await file.text()

    assert [piece async for piece in file.stream()] == [b"a,b\n1,2"]


@respx.mock
async def test_saves_a_file_to_disk(tmp_path: Path) -> None:
    respx.get(URL).respond(200, content=b"a,b\n1,2")
    path = tmp_path / "report.csv"

    await link_file(max_buffered_bytes=1).save(path)

    assert path.read_bytes() == b"a,b\n1,2"


@respx.mock
async def test_deletes_a_partly_saved_file_when_its_download_fails(
    tmp_path: Path,
) -> None:
    respx.get(URL).mock(
        side_effect=[
            httpx.Response(200, stream=DroppingStream(b"a,b")),
            httpx.Response(404),
        ]
    )
    path = tmp_path / "report.csv"

    with pytest.raises(AgentJamError, match="storage answered with 404"):
        await link_file().save(path)

    assert not path.exists()


async def test_reads_a_file_from_a_data_url() -> None:
    access = FileAccess(max_buffered_bytes=1024)
    file = construct_linked_file(DETAILS, "data:text/csv,a%2Cb", access)

    assert (await file.file()).data == b"a,b"


async def test_raises_why_a_file_it_cant_link_is_unavailable() -> None:
    access = FileAccess(max_buffered_bytes=1024)
    file = construct_unavailable_file(DETAILS, "No copy was kept", access)

    with pytest.raises(AgentJamError, match="No copy was kept"):
        await file.read()


async def test_hands_received_files_of_a_known_task_their_task_file() -> None:
    receiver = FileReceiver(64, refuse_link, refuse_text)

    access = receiver.access_file(ATTACHMENT.task, "attachment", "a1")

    assert access.source == ATTACHMENT
    assert receiver.access_file(None, "attachment", "a1").source is None


async def test_reads_a_text_of_a_task_whole_through_the_task_it_belongs_to() -> None:
    read: list[TextRef] = []

    async def read_text(text: TextRef) -> str:
        read.append(text)

        return "The whole plan"

    receiver = FileReceiver(64, refuse_link, read_text)

    assert await receiver.read_text(PLAN.task, "a1") == "The whole plan"
    assert read == [PLAN]


def test_finds_the_task_file_a_linked_handle_reads_only_while_it_lives() -> None:
    file = construct_linked_file(
        DETAILS, URL, FileAccess(max_buffered_bytes=1024, source=ATTACHMENT)
    )
    copy = replace(file)
    handle = id(file)

    assert find_file_source(file) == ATTACHMENT
    assert find_file_source(copy) is None

    del file
    gc.collect()

    assert handle not in FILE_SOURCES


def test_knows_no_task_file_for_files_linked_without_one_held_in_memory_or_unavailable() -> (
    None
):
    sourced = FileAccess(max_buffered_bytes=1024, source=ATTACHMENT)
    files = [
        construct_linked_file(DETAILS, URL, FileAccess(max_buffered_bytes=1024)),
        construct_memory_file(DETAILS, b"a,b", sourced),
        construct_unavailable_file(DETAILS, "No copy was kept", sourced),
    ]

    assert [find_file_source(file) for file in files] == [None, None, None]


@respx.mock
async def test_requests_a_fresh_link_to_a_tasks_file_as_one_of_its_parties() -> None:
    route = respx.get(LINK_URL).respond(200, json={"data": {"url": RENEWED_URL}})

    assert await request_file_link(ACCOUNT, "bob", ATTACHMENT) == RENEWED_URL
    assert route.calls[0].request.headers["authorization"] == "Bearer key"
    assert route.calls[0].request.headers[AGENT_NAME_HEADER] == "bob"


@respx.mock
async def test_raises_the_apis_reason_when_it_refuses_a_fresh_link() -> None:
    respx.get(LINK_URL).respond(
        404, json={"data": {"message": "No such file in this task"}}
    )

    with pytest.raises(
        AgentJamError,
        match=r"^Couldn't renew the link to attachment a1: No such file in this task$",
    ):
        await request_file_link(ACCOUNT, "bob", ATTACHMENT)


@respx.mock
async def test_requests_a_finished_text_artifact_of_a_task_whole_as_one_of_its_parties() -> (
    None
):
    route = respx.get(TEXT_URL).respond(200, text="The whole plan")

    assert await request_artifact_text(ACCOUNT, "bob", PLAN) == "The whole plan"
    assert route.calls[0].request.headers["authorization"] == "Bearer key"
    assert route.calls[0].request.headers[AGENT_NAME_HEADER] == "bob"


@respx.mock
async def test_raises_the_apis_reason_when_it_refuses_a_text() -> None:
    respx.get(TEXT_URL).respond(
        404, json={"data": {"message": "Task t1 finished no text artifact a1"}}
    )

    with pytest.raises(
        AgentJamError,
        match=r"^Couldn't read text artifact a1: Task t1 finished no text artifact a1$",
    ):
        await request_artifact_text(ACCOUNT, "bob", PLAN)
