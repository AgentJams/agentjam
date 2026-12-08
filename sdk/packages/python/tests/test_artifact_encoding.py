import asyncio
import base64
from collections.abc import AsyncIterable, AsyncIterator, Callable
from dataclasses import asdict

import pytest
import respx

from agentjam import _artifacts
from agentjam._artifacts import (
    MAX_ARTIFACT_KEY_LENGTH,
    MAX_ARTIFACT_NAME_BYTES,
    MAX_FRAME_BYTES,
    STREAM_FLUSH,
    ArtifactAssembler,
    ArtifactChunk,
    Backlog,
    assert_artifact_key,
    download_text,
    encode,
    encode_upload,
)
from agentjam._attachments import (
    attachment,
    construct_upload,
    receive_attachment,
    receive_attachments,
)
from agentjam._content import LabeledContent, unlabel
from agentjam._errors import AgentJamError
from agentjam._files import File, RemoteFile, StreamedFile
from agentjam._protocol import (
    ArtifactEnvelope,
    AttachmentRef,
    TaskRecapRef,
)
from agentjam._recaps import recap_from_wire
from agentjam._types import (
    ArtifactEvent,
    DeltaEvent,
    RecappedText,
    TaskEvent,
    TextArtifact,
)
from agentjam._utils import encode_json
from tests.files import construct_receiver

LARGE_TEXT = "a" + '€😀"\\\n\u0001' * (MAX_FRAME_BYTES // 8)

CSV_URL = f"data:text/csv;base64,{base64.b64encode(b'a,b').decode()}"

BLOB_URL = "https://blobs.example/report.csv"


def measure_chunk(chunk: ArtifactChunk) -> int:
    return len(encode_json(asdict(chunk)).encode())


def assert_text_fits(chunks: list[ArtifactChunk]) -> None:
    for chunk in chunks:
        assert measure_chunk(chunk) < MAX_FRAME_BYTES * 0.75
        assert chunk.chunk.encode().decode() == chunk.chunk


def list_last_flags(chunks: list[ArtifactChunk]) -> list[bool]:
    return [chunk.last for chunk in chunks]


def expect_only_last(chunks: list[ArtifactChunk]) -> list[bool]:
    return [False] * (len(chunks) - 1) + [True]


async def collect(
    text: str | AsyncIterable[str | bytes],
    *,
    name: str | None = None,
    mime_type: str | None = None,
    key: str | None = None,
) -> list[ArtifactChunk]:
    chunks = encode(text, name=name, mime_type=mime_type, key=key)

    return [chunk async for chunk in chunks]


async def stream_of(*pieces: str | bytes) -> AsyncIterator[str | bytes]:
    for piece in pieces:
        yield piece


async def trickle(*tokens: str) -> AsyncIterator[str]:
    for token in tokens:
        yield token
        await asyncio.sleep(STREAM_FLUSH / 10)


async def crash_after(*pieces: str) -> AsyncIterator[str]:
    for piece in pieces:
        yield piece

    raise RuntimeError("model crashed")


def construct_assembler() -> ArtifactAssembler:
    return ArtifactAssembler(construct_receiver(), None)


async def read_artifact(events: list[TaskEvent]) -> tuple[str, bytes]:
    finished = events[-1]
    assert isinstance(finished, ArtifactEvent)
    assert isinstance(finished.artifact, RemoteFile)

    return finished.artifact.name, await finished.artifact.read()


def construct_envelope(**fields: object) -> ArtifactEnvelope:
    routing = {"sender": "bob", "to": "alice", "task_id": "p", "id": "c1"}

    return ArtifactEnvelope.model_validate({**routing, **fields})


def construct_stored_chunk(url: str) -> ArtifactEnvelope:
    return construct_envelope(
        id="c2",
        artifact_id="report",
        kind="file",
        name="report.csv",
        mime_type="text/csv",
        chunk="",
        last=True,
        url=url,
    )


async def test_splits_a_streams_large_text_pieces_without_breaking_characters(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # WARNING: splitting LARGE_TEXT can outlast the real flush window on slow runners, which would send "!" alone.
    monkeypatch.setattr(_artifacts, "STREAM_FLUSH", 60)

    chunks = await collect(stream_of(LARGE_TEXT, "!"))

    assert len(chunks) == 6
    assert_text_fits(chunks)
    assert "".join(chunk.chunk for chunk in chunks) == f"{LARGE_TEXT}!"


async def test_merges_a_streams_pieces_that_arrive_while_its_previous_chunk_is_sent() -> (
    None
):
    gate = asyncio.Event()

    async def burst() -> AsyncIterator[str]:
        yield "a"
        await gate.wait()
        yield "b"
        yield "c"

    chunks = encode(burst())
    first = await anext(chunks)
    gate.set()
    await asyncio.sleep(0.005)
    rest = [chunk async for chunk in chunks]

    assert (first.chunk, first.last) == ("a", False)
    assert [(chunk.chunk, chunk.last) for chunk in rest] == [("bc", True)]


async def test_merges_a_streams_pieces_that_arrive_within_a_flush_window() -> None:
    chunks = await collect(trickle("a", "b", "c", "d"))

    assert [(chunk.chunk, chunk.last) for chunk in chunks] == [
        ("a", False),
        ("bcd", True),
    ]


async def test_marks_only_the_last_slice_of_a_streams_final_pieces_as_last() -> None:
    chunks = await collect(stream_of(LARGE_TEXT))

    assert list_last_flags(chunks) == expect_only_last(chunks)


async def test_follows_a_stream_that_ends_after_its_last_chunk_with_an_empty_final_chunk() -> (
    None
):
    gate = asyncio.Event()

    async def stalled() -> AsyncIterator[str]:
        yield "a"
        await gate.wait()

    chunks = encode(stalled())
    first = await anext(chunks)
    gate.set()
    rest = [chunk async for chunk in chunks]

    assert (first.chunk, first.last) == ("a", False)
    assert [(chunk.chunk, chunk.last) for chunk in rest] == [("", True)]


async def test_sends_an_empty_stream_as_one_final_chunk() -> None:
    chunks = await collect(stream_of())

    assert [(chunk.kind, chunk.chunk, chunk.last) for chunk in chunks] == [
        ("text", "", True)
    ]


async def test_never_marks_a_failing_streams_pieces_as_last() -> None:
    sent: list[ArtifactChunk] = []

    async def send_all() -> None:
        async for chunk in encode(crash_after("a")):
            sent.append(chunk)

    with pytest.raises(RuntimeError, match="model crashed"):
        await send_all()

    assert not any(chunk.last for chunk in sent)


async def test_fails_a_stream_that_mixes_text_and_bytes() -> None:
    with pytest.raises(AgentJamError, match="can't mix text and bytes"):
        await collect(stream_of("text", b"\x01"))


async def test_stops_reading_a_stream_ahead_once_a_chunks_worth_is_waiting() -> None:
    reads = 0

    async def endless() -> AsyncIterator[str]:
        nonlocal reads
        while True:
            reads += 1
            yield LARGE_TEXT

    chunks = encode(endless())
    await anext(chunks)
    await asyncio.sleep(0.005)

    assert reads == 2

    await chunks.aclose()


async def test_holds_an_update_until_the_stream_sends_the_pieces_read_before_it() -> (
    None
):
    backlog = Backlog()
    chunks = encode(stream_of("a", "b"), backlog=backlog)

    await anext(chunks)
    await asyncio.sleep(0.005)
    sent = backlog.wait_for_sent()
    await asyncio.sleep(0.005)

    assert not sent.done()

    rest = [chunk async for chunk in chunks]

    assert sent.done()
    assert [chunk.chunk for chunk in rest] == ["b"]


async def test_splits_a_large_string_into_frame_sized_chunks_without_breaking_characters() -> (
    None
):
    chunks = await collect(LARGE_TEXT)

    assert len(chunks) == 5
    assert list_last_flags(chunks) == expect_only_last(chunks)
    assert_text_fits(chunks)
    assert "".join(chunk.chunk for chunk in chunks) == LARGE_TEXT


async def test_sends_an_empty_string_as_one_final_chunk() -> None:
    chunks = await collect("")

    assert [(chunk.kind, chunk.chunk, chunk.last) for chunk in chunks] == [
        ("text", "", True)
    ]


@pytest.mark.parametrize(
    "content",
    [lambda: "x", lambda: stream_of("x")],
    ids=["string", "stream"],
)
async def test_truncates_a_long_name_in_every_chunk_without_breaking_characters(
    content: Callable[[], str | AsyncIterable[str | bytes]],
) -> None:
    name = "a" + "😀" * MAX_ARTIFACT_NAME_BYTES

    chunks = await collect(content(), name=name)

    assert {chunk.name for chunk in chunks} == {"a" + "😀" * 255}


@pytest.mark.parametrize(
    ("length", "truncated"),
    [
        (MAX_ARTIFACT_NAME_BYTES, MAX_ARTIFACT_NAME_BYTES),
        (MAX_ARTIFACT_NAME_BYTES + 1, MAX_ARTIFACT_NAME_BYTES),
    ],
    ids=["keeps", "cuts"],
)
async def test_limits_a_name_to_its_maximum_bytes(length: int, truncated: int) -> None:
    [chunk] = await collect("x", name="n" * length)

    assert chunk.name == "n" * truncated


@pytest.mark.parametrize(
    ("key", "given"),
    [
        ("", "a string of 0 characters"),
        ("k" * (MAX_ARTIFACT_KEY_LENGTH + 1), "a string of 257 characters"),
        (7, "a int"),
    ],
    ids=["empty", "too long", "not a string"],
)
def test_refuses_an_invalid_key(key: object, given: str) -> None:
    with pytest.raises(AgentJamError, match=f"at most 256 characters, not {given}$"):
        assert_artifact_key(key)


def test_accepts_a_key_of_256_characters_or_none() -> None:
    assert_artifact_key("k" * MAX_ARTIFACT_KEY_LENGTH)
    assert_artifact_key(None)


@pytest.mark.parametrize(
    "content",
    [lambda: LARGE_TEXT, lambda: stream_of("a", "b")],
    ids=["large string", "stream"],
)
async def test_sends_the_key_with_every_chunk(
    content: Callable[[], str | AsyncIterable[str | bytes]],
) -> None:
    chunks = await collect(content(), key="k")

    assert chunks
    assert {chunk.key for chunk in chunks} == {"k"}


def test_sends_the_key_and_labels_with_an_uploads_only_chunk() -> None:
    file = File(b"a,b", "data.csv", "text/csv")

    chunk = encode_upload(
        file, unlabel(LabeledContent(file, name="report.csv", key="export")), "u1"
    )

    assert (chunk.upload_id, chunk.key, chunk.last, chunk.chunk) == (
        "u1",
        "export",
        True,
        "",
    )
    assert (chunk.name, chunk.mime_type) == ("report.csv", "text/csv")


async def test_leaves_the_key_off_an_unkeyed_artifacts_chunks() -> None:
    [chunk] = await collect("x")

    assert chunk.key is None


async def test_assembles_streamed_text_as_deltas_followed_by_the_artifact() -> None:
    assembler = construct_assembler()
    chunks = await collect(stream_of("Hello", "", ", world"), key="greeting")
    envelopes = [construct_envelope(**asdict(chunk)) for chunk in chunks]

    events = [
        event for envelope in envelopes for event in await assembler.add(envelope)
    ]

    artifact_id = chunks[0].artifact_id
    assert events == [
        DeltaEvent(artifact_id=artifact_id, chunk="Hello", key="greeting"),
        DeltaEvent(artifact_id=artifact_id, chunk=", world", key="greeting"),
        ArtifactEvent(
            artifact=TextArtifact(id=artifact_id, text="Hello, world", key="greeting")
        ),
    ]


async def test_assembles_a_single_chunk_without_deltas() -> None:
    assembler = construct_assembler()
    [chunk] = await collect("Summary", name="summary.md", mime_type="text/markdown")

    events = await assembler.add(construct_envelope(**asdict(chunk)))

    assert events == [
        ArtifactEvent(
            artifact=TextArtifact(
                id=chunk.artifact_id,
                text="Summary",
                name="summary.md",
                mime_type="text/markdown",
            )
        )
    ]


async def test_reassembles_a_large_string() -> None:
    assembler = construct_assembler()
    chunks = await collect(LARGE_TEXT)

    events = [
        event
        for chunk in chunks
        for event in await assembler.add(construct_envelope(**asdict(chunk)))
    ]

    finished = events[-1]
    assert isinstance(finished, ArtifactEvent)
    assert isinstance(finished.artifact, TextArtifact)
    assert finished.artifact.text == LARGE_TEXT


async def test_links_a_file_a_relay_replays_by_its_url() -> None:
    assembler = construct_assembler()

    [finished] = await assembler.add(construct_stored_chunk(CSV_URL))

    assert isinstance(finished, ArtifactEvent)
    assert isinstance(finished.artifact, RemoteFile)
    assert (finished.artifact.id, finished.artifact.mime_type) == ("report", "text/csv")
    assert await read_artifact([finished]) == ("report.csv", b"a,b")


async def test_fails_a_file_that_arrives_without_a_link() -> None:
    unlinked = construct_stored_chunk(CSV_URL).model_copy(update={"url": None})

    with pytest.raises(
        AgentJamError,
        match=r"^File artifact report arrived without a link to the stored file$",
    ):
        await construct_assembler().add(unlinked)


@respx.mock
async def test_downloads_a_replayed_file_from_its_link_only_once_read() -> None:
    route = respx.get(BLOB_URL).respond(200, content=b"a,b")

    events = await construct_assembler().add(construct_stored_chunk(BLOB_URL))

    assert not route.called
    assert await read_artifact(events) == ("report.csv", b"a,b")


@respx.mock
async def test_fails_to_read_a_replayed_file_that_cant_be_downloaded() -> None:
    respx.get(BLOB_URL).respond(404)
    events = await construct_assembler().add(construct_stored_chunk(BLOB_URL))

    with pytest.raises(
        AgentJamError,
        match=r"^Couldn't download file report\.csv: storage answered with 404$",
    ):
        await read_artifact(events)


@respx.mock
async def test_downloads_a_replayed_text_artifact_right_away() -> None:
    respx.get(BLOB_URL).respond(200, text="Done")
    stored = construct_stored_chunk(BLOB_URL).model_copy(update={"kind": "text"})

    [finished] = await construct_assembler().add(stored)

    assert isinstance(finished, ArtifactEvent)
    assert isinstance(finished.artifact, TextArtifact)
    assert finished.artifact.text == "Done"


async def test_decodes_percent_encoded_data_urls_as_text() -> None:
    assert await download_text("data:text/plain,a%20b", "note") == "a b"


async def test_names_text_and_labels_bytes_by_default() -> None:
    text = await construct_upload("hello")
    binary = await construct_upload(stream_of(b"\x01", b"\x02"))

    assert text == File(b"hello", "attachment.txt", "text/plain")
    assert isinstance(binary, StreamedFile)
    assert (binary.name, binary.mime_type) == ("attachment", "application/octet-stream")
    assert [piece async for piece in binary.stream] == [b"\x01", b"\x02"]


async def test_lets_labels_override_a_files_own_name_and_type() -> None:
    original = File(b"x", "draft.md", "text/markdown")

    relabeled = await construct_upload(attachment(original, name="final.md"))

    assert await construct_upload(original) is original
    assert (relabeled.name, relabeled.mime_type) == ("final.md", "text/markdown")


async def test_links_attachments_the_relay_linked_in_order() -> None:
    refs = [
        AttachmentRef(
            attachment_id="a1", name="a.csv", mime_type="text/csv", url=CSV_URL
        ),
        AttachmentRef(attachment_id="a2", url="data:,hi"),
    ]

    attachments = receive_attachments(refs, construct_receiver())

    assert [(item.id, item.name, item.mime_type) for item in attachments] == [
        ("a1", "a.csv", "text/csv"),
        ("a2", "a2", None),
    ]
    assert [await item.read() for item in attachments] == [b"a,b", b"hi"]
    assert receive_attachments(None, construct_receiver()) == []


async def test_refuses_an_attachment_without_a_link() -> None:
    with pytest.raises(AgentJamError, match="sent attachment a1 without a link"):
        receive_attachment(
            AttachmentRef(attachment_id="a1"), construct_receiver(), None
        )


async def test_recaps_a_task_whose_files_download_only_once_asked_to() -> None:
    recap = TaskRecapRef.model_validate(
        {
            "taskId": "t1",
            "requester": "alice",
            "text": "Export",
            "status": "completed",
            "updates": [],
            "history": [],
            "attachments": [{"attachmentId": "a1", "name": "in.csv", "url": CSV_URL}],
            "artifacts": [
                {"artifactId": "r1", "kind": "text", "text": "Done", "truncated": True},
                {"artifactId": "r2", "kind": "file", "key": "export"},
            ],
            "createdAt": "2026-01-01T00:00:00Z",
        }
    )

    recapped = recap_from_wire(recap, construct_receiver())

    [attached] = recapped.attachments
    text, file = recapped.artifacts
    assert isinstance(text, RecappedText)
    assert isinstance(file, RemoteFile)
    assert (text.text, text.truncated) == ("Done", True)
    assert (file.name, file.key) == ("r2", "export")
    assert recapped.ended_at is None
    assert recapped.created_at.tzinfo is not None
    assert (attached.name, await attached.read()) == ("in.csv", b"a,b")
    with pytest.raises(AgentJamError, match="kept no copy of file r2"):
        await file.read()
