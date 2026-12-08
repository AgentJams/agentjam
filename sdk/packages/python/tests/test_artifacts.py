import asyncio
import base64
from collections.abc import AsyncIterator, Callable
from typing import Any, cast

import pytest
import respx

from agentjam import (
    AgentJamError,
    ArtifactSource,
    IncomingTask,
    MemoryRelay,
    OutgoingTask,
    Relay,
    TaskFailedError,
    artifact,
    current_task,
)
from agentjam._agent_options import OnTask
from agentjam._artifacts import (
    MAX_ARTIFACT_KEY_LENGTH,
    MAX_FRAME_BYTES,
    MAX_TEXT_ARTIFACT_BYTES,
)
from agentjam._files import File, RemoteFile
from agentjam._protocol import (
    AcceptEnvelope,
    ArtifactEnvelope,
    CancelEnvelope,
    CompleteEnvelope,
    DeliveredEnvelope,
    FailEnvelope,
    ProposeEnvelope,
)
from agentjam._signals import Signal
from agentjam._types import (
    Artifact,
    ArtifactEvent,
    DeltaEvent,
    TaskEvent,
    TextArtifact,
)
from tests.helpers import (
    ExtendedRelay,
    ManualRelay,
    card,
    collect,
    drain,
    join,
    launch,
    sleep,
    wait_until,
)

LARGE_TEXT = "a" + '€😀"\\\n\u0001' * (MAX_FRAME_BYTES // 8)

CSV_URL = f"data:text/csv;base64,{base64.b64encode(b'a,b').decode()}"

BLOB_URL = "https://blobs.example/report.csv"

PROPOSAL = ProposeEnvelope(id="p1", to="worker", text="Go")


def construct_large_bytes() -> bytes:
    half = MAX_FRAME_BYTES // 2

    return bytes(half) + bytes([1]) * half + bytes([2]) * half


async def delegate(on_task: OnTask, network: Relay | None = None) -> OutgoingTask:
    relay = network or MemoryRelay()
    await launch("worker", network=relay, on_task=on_task)
    alice = await launch("alice", network=relay)

    return await alice.propose("worker", "Go")


async def get_file(received: Artifact | None) -> File:
    assert isinstance(received, RemoteFile), f"Expected a file, not {received}"

    return await received.file()


def get_text(received: Artifact | None) -> TextArtifact:
    assert isinstance(received, TextArtifact), f"Expected text, not {received}"

    return received


def list_artifacts(events: list[TaskEvent]) -> list[Artifact]:
    return [event.artifact for event in events if isinstance(event, ArtifactEvent)]


def list_artifact_envelopes(inbox: list[Any]) -> list[ArtifactEnvelope]:
    return [envelope for envelope in inbox if isinstance(envelope, ArtifactEnvelope)]


async def words() -> AsyncIterator[str]:
    yield "Hello"
    yield ""
    yield ", world"


async def bytes_stream() -> AsyncIterator[bytes]:
    yield b"\x01\x02"
    yield b"\x03"


async def stream_of(*pieces: str) -> AsyncIterator[str]:
    for piece in pieces:
        yield piece


async def slow() -> AsyncIterator[str]:
    await sleep(0.02)
    yield "late"


async def answer_with_tool() -> AsyncIterator[str]:
    yield "a"
    task = current_task()
    assert task is not None
    await task.update("tool ran")
    yield "b"


async def broken() -> AsyncIterator[str]:
    yield "partial"
    raise RuntimeError("stream broke")


async def mixed() -> AsyncIterator[str | bytes]:
    yield "text"
    yield b"\x01"


class Pieces:
    """An async iterable that isn't a generator, like a stream an SDK hands out."""

    def __init__(self, *pieces: str) -> None:
        self._pieces = list(pieces)

    def __aiter__(self) -> "Pieces":
        return self

    async def __anext__(self) -> str:
        if not self._pieces:
            raise StopAsyncIteration

        return self._pieces.pop(0)


async def test_delivers_multiple_artifacts_in_order_including_files() -> None:
    task = await delegate(
        lambda task, agent: ["Summary", File(b"a,b", "data.csv", "text/csv")]
    )

    summary, data = await task.result()

    assert summary == TextArtifact(id=summary.id, text="Summary")
    assert await get_file(data) == File(b"a,b", "data.csv", "text/csv")


async def test_attaches_names_and_mime_types_with_artifact() -> None:
    task = await delegate(
        lambda task, agent: [
            artifact("# Title", name="notes.md", mime_type="text/markdown"),
            artifact(File(b"x", "raw.bin"), name="renamed.bin", mime_type="image/png"),
        ]
    )

    notes, image = await task.result()

    assert notes == TextArtifact(
        id=notes.id, text="# Title", name="notes.md", mime_type="text/markdown"
    )
    assert await get_file(image) == File(b"x", "renamed.bin", "image/png")


async def test_streams_text_as_deltas_followed_by_the_assembled_artifact() -> None:
    task = await delegate(lambda task, agent: artifact(words(), name="greeting.txt"))

    events = await collect(task.events())

    first = events[0]
    assert isinstance(first, DeltaEvent)
    artifact_id = first.artifact_id
    assert events == [
        DeltaEvent(artifact_id=artifact_id, chunk="Hello"),
        DeltaEvent(artifact_id=artifact_id, chunk=", world"),
        ArtifactEvent(
            artifact=TextArtifact(
                id=artifact_id, text="Hello, world", name="greeting.txt"
            )
        ),
    ]


async def test_uploads_a_stream_of_bytes_as_a_file_artifact() -> None:
    task = await delegate(lambda task, agent: artifact(bytes_stream(), name="blob.bin"))

    events = await collect(task.events())

    assert [event.type for event in events] == ["artifact"]
    assert await get_file(list_artifacts(events)[0]) == File(
        b"\x01\x02\x03", "blob.bin"
    )


async def test_accepts_async_iterables_that_arent_generators() -> None:
    task = await delegate(lambda task, agent: Pieces("a", "b"))

    [received] = await task.result()

    assert get_text(received).text == "ab"


async def test_sends_delivered_artifacts_before_returned_ones() -> None:
    async def deliver_first(task: IncomingTask, agent: object) -> str:
        await task.deliver("first")

        return "second"

    delegated = await delegate(deliver_first)

    assert [get_text(each).text for each in await delegated.result()] == [
        "first",
        "second",
    ]


async def test_completes_only_after_every_delivery_finishes_even_ones_that_werent_awaited() -> (
    None
):
    deliveries: list[asyncio.Task[None]] = []

    async def deliver_later(task: IncomingTask, agent: object) -> None:
        deliveries.append(asyncio.create_task(task.deliver(slow())))
        await asyncio.sleep(0)

    delegated = await delegate(deliver_later)

    assert [get_text(each).text for each in await delegated.result()] == ["late"]


async def test_keeps_current_task_available_while_returned_streams_are_read() -> None:
    task = await delegate(lambda task, agent: answer_with_tool())

    events = await collect(task.events())

    assert [event.type for event in events] == ["delta", "update", "delta", "artifact"]


async def test_fails_the_task_and_drops_the_partial_artifact_when_a_stream_raises() -> (
    None
):
    task = await delegate(lambda task, agent: broken())
    events: list[TaskEvent] = []

    with pytest.raises(TaskFailedError):
        await task.result()

    with pytest.raises(TaskFailedError, match="stream broke"):
        await drain(task.events(), events)

    assert [event.type for event in events] == ["delta"]


async def test_fails_the_task_when_a_stream_mixes_text_and_bytes() -> None:
    task = await delegate(lambda task, agent: mixed())

    with pytest.raises(TaskFailedError, match="can't mix text and bytes"):
        await task.result()


async def test_stops_reading_a_stream_once_the_task_is_canceled() -> None:
    closed = False

    async def endless() -> AsyncIterator[str]:
        nonlocal closed
        try:
            while True:
                yield "tick"
                await sleep(0.005)
        finally:
            closed = True

    task = await delegate(lambda task, agent: endless())

    async for event in task.events():
        if event.type == "delta":
            break

    await task.cancel()

    await wait_until(lambda: closed)


@pytest.mark.parametrize(
    "content",
    [lambda: stream_of(LARGE_TEXT), lambda: LARGE_TEXT],
    ids=["streams large text pieces", "large string"],
)
async def test_reassembles_large_text(content: Callable[[], ArtifactSource]) -> None:
    task = await delegate(lambda task, agent: content())

    [received] = await task.result()

    assert get_text(received).text == LARGE_TEXT


async def deliver_keyed(key: object) -> Exception:
    """Delegates a task that delivers an artifact under `key`, returning why the delivery failed."""
    rejection: asyncio.Future[Exception] = asyncio.get_running_loop().create_future()

    async def deliver(task: IncomingTask, agent: object) -> None:
        try:
            await task.deliver(artifact("x", key=cast(str, key)))
        except Exception as error:
            rejection.set_result(error)

    task = await delegate(deliver)

    with pytest.raises(TaskFailedError):
        await task.result()

    return await rejection


@pytest.mark.parametrize(
    "key",
    ["", "k" * (MAX_ARTIFACT_KEY_LENGTH + 1), 7],
    ids=["an empty key", "a key over 256 characters", "a key that isn't a string"],
)
async def test_refuses_to_deliver_an_invalid_key(key: object) -> None:
    error = await deliver_keyed(key)

    assert isinstance(error, AgentJamError)
    assert "at most 256 characters" in str(error)


async def test_accepts_a_key_of_256_characters() -> None:
    key = "k" * MAX_ARTIFACT_KEY_LENGTH
    task = await delegate(lambda task, agent: artifact("x", key=key))

    [received] = await task.result()

    assert (get_text(received).text, received.key) == ("x", key)


async def test_returns_only_a_keys_latest_revision_from_result_while_events_yields_every_revision() -> (
    None
):
    async def revise(task: IncomingTask, agent: object) -> None:
        await task.deliver(artifact("draft", key="report"))
        await task.deliver("notes")
        await task.deliver(artifact("final", key="report"))

    task = await delegate(revise)

    events = await collect(task.events())

    assert [
        (get_text(each).text, each.key, each.revision)
        for each in list_artifacts(events)
    ] == [("draft", "report", 1), ("notes", None, None), ("final", "report", 2)]
    assert [
        (get_text(each).text, each.key, each.revision) for each in await task.result()
    ] == [("notes", None, None), ("final", "report", 2)]


async def test_numbers_each_keys_revisions_on_their_own() -> None:
    async def revise(task: IncomingTask, agent: object) -> None:
        await task.deliver(artifact("a1", key="a"))
        await task.deliver(artifact("b1", key="b"))
        await task.deliver(artifact("a2", key="a"))

    task = await delegate(revise)

    assert [
        (get_text(each).text, each.key, each.revision) for each in await task.result()
    ] == [("b1", "b", 1), ("a2", "a", 2)]


async def test_keeps_every_unkeyed_artifact() -> None:
    task = await delegate(lambda task, agent: ["same", "same"])

    first, second = await task.result()

    assert first == TextArtifact(id=first.id, text="same")
    assert second == TextArtifact(id=second.id, text="same")


async def test_tags_every_delta_of_a_keyed_stream_with_its_key() -> None:
    task = await delegate(lambda task, agent: artifact(words(), key="greeting"))

    events = await collect(task.events())

    assert [
        (event.key, event.chunk) for event in events if isinstance(event, DeltaEvent)
    ] == [("greeting", "Hello"), ("greeting", ", world")]


async def propose_to_bob(text: str) -> tuple[OutgoingTask, ManualRelay]:
    """Proposes a task to "bob" over a relay the test answers for him, and returns it once he accepts."""
    relay = ManualRelay()
    alice = await launch("alice", network=relay)
    proposing = asyncio.create_task(alice.propose("bob", text, idempotency_key="p"))
    await wait_until(lambda: len(relay.sent) == 1)

    await relay.deliver(AcceptEnvelope(sender="bob", to="alice", id="a", reply_to="p"))

    return await proposing, relay


def construct_finished(
    id: str, text: str, revision: int | None = None
) -> ArtifactEnvelope:
    return ArtifactEnvelope(
        sender="bob",
        to="alice",
        task_id="p",
        id=id,
        artifact_id=id,
        kind="text",
        key="report",
        revision=revision,
        chunk=text,
        last=True,
    )


COMPLETE = CompleteEnvelope(sender="bob", to="alice", task_id="p", id="done")


async def test_keeps_a_newer_revision_that_finished_before_an_older_one() -> None:
    task, relay = await propose_to_bob("Report")

    await relay.deliver(construct_finished("r2", "newer", 2))
    await relay.deliver(construct_finished("r1", "older", 1))
    await relay.deliver(COMPLETE)

    [received] = await task.result()

    assert (get_text(received).text, received.revision) == ("newer", 2)


async def test_keeps_the_last_finished_delivery_of_a_key_from_a_relay_that_doesnt_number_revisions() -> (
    None
):
    task, relay = await propose_to_bob("Report")

    await relay.deliver(construct_finished("r1", "first"))
    await relay.deliver(construct_finished("r2", "second"))
    await relay.deliver(COMPLETE)

    [received] = await task.result()

    assert (get_text(received).text, received.key, received.revision) == (
        "second",
        "report",
        None,
    )


async def run_for_client(relay: Relay, on_task: OnTask) -> list[DeliveredEnvelope]:
    """Runs `on_task` for a "client" that joins `relay` directly, and returns its inbox once the task completes."""
    await launch("worker", network=relay, on_task=on_task)
    client = await join(relay, card("client"))
    await client.connection.send(PROPOSAL)

    await wait_until(
        lambda: bool(client.inbox) and client.inbox[-1].type == "task.complete"
    )

    return client.inbox


async def test_uploads_a_file_and_sends_one_envelope_the_relay_links_to_it_with_no_deltas() -> (
    None
):
    content = construct_large_bytes()
    task = await delegate(lambda task, agent: File(content, "large.bin"))

    events = await collect(task.events())

    assert not any(event.type == "delta" for event in events)
    assert (await get_file(list_artifacts(events)[0])).data == content


async def test_names_the_upload_the_files_name_and_its_mime_type_in_an_empty_last_chunk() -> (
    None
):
    inbox = await run_for_client(
        MemoryRelay(),
        lambda task, agent: artifact(
            File(b"a,b", "data.csv", "text/csv"), name="report.csv"
        ),
    )

    [envelope] = list_artifact_envelopes(inbox)

    assert (envelope.kind, envelope.name, envelope.mime_type) == (
        "file",
        "report.csv",
        "text/csv",
    )
    assert (envelope.chunk, envelope.last) == ("", True)
    assert isinstance(envelope.upload_id, str)
    assert envelope.url is not None
    assert envelope.url.startswith("data:text/csv;base64,")


async def test_carries_a_keyed_uploads_key_and_revision_to_the_requester() -> None:
    inbox = await run_for_client(
        MemoryRelay(),
        lambda task, agent: artifact(File(b"a,b", "data.csv"), key="export"),
    )

    [envelope] = list_artifact_envelopes(inbox)

    assert isinstance(envelope.upload_id, str)
    assert (envelope.key, envelope.revision) == ("export", 1)


@pytest.mark.parametrize(
    "output",
    [lambda: "Summary", lambda: Pieces("Sum", "mary")],
    ids=["text", "text streams"],
)
async def test_keeps_sending_text_as_chunks(
    output: Callable[[], ArtifactSource],
) -> None:
    inbox = await run_for_client(MemoryRelay(), lambda task, agent: output())

    envelopes = list_artifact_envelopes(inbox)

    assert envelopes
    assert all(envelope.upload_id is None for envelope in envelopes)


async def test_fails_the_task_with_the_relays_refusal_once_a_text_stream_passes_the_cap_on_a_text_artifact() -> (
    None
):
    piece = "x" * (1024 * 1024)
    task = await delegate(lambda task, agent: stream_of(*[piece] * 5))

    with pytest.raises(
        TaskFailedError, match="A task's text artifact can be at most 4 MiB"
    ):
        await task.result()


async def test_fails_the_task_with_the_relays_refusal_once_its_texts_pass_the_cap_on_a_tasks_text() -> (
    None
):
    task = await delegate(
        lambda task, agent: [
            *["x" * MAX_TEXT_ARTIFACT_BYTES] * 4,
            artifact(stream_of("y")),
        ]
    )

    with pytest.raises(TaskFailedError, match="and all its text 16 MiB"):
        await task.result()


@pytest.mark.parametrize("character", ["x", "€"], ids=["ascii", "multibyte"])
async def test_uploads_a_string_past_the_cap_on_a_text_artifact_as_a_text_file_keeping_its_name_and_key(
    character: str,
) -> None:
    text = character * (MAX_TEXT_ARTIFACT_BYTES // len(character.encode()) + 1)

    task = await delegate(
        lambda task, agent: artifact(text, name="report.md", key="report")
    )

    [received] = await task.result()

    assert isinstance(received, RemoteFile)
    assert (received.name, received.mime_type, received.key) == (
        "report.md",
        "text/plain; charset=utf-8",
        "report",
    )
    assert await received.text() == text


async def test_sends_a_string_as_long_as_the_cap_on_a_text_artifact_as_text() -> None:
    text = "x" * MAX_TEXT_ARTIFACT_BYTES

    inbox = await run_for_client(MemoryRelay(), lambda task, agent: text)

    assert all(envelope.kind == "text" for envelope in list_artifact_envelopes(inbox))


async def test_uploads_bytes_and_byte_streams_as_files() -> None:
    inbox = await run_for_client(
        MemoryRelay(), lambda task, agent: [b"\x01", artifact(bytes_stream())]
    )

    envelopes = list_artifact_envelopes(inbox)

    assert len(envelopes) == 2
    assert all(isinstance(envelope.upload_id, str) for envelope in envelopes)


@pytest.mark.parametrize(
    "output",
    [lambda: bytes_stream(), lambda: File(b"a,b", "data.csv")],
    ids=["byte stream", "file"],
)
async def test_fails_a_file_over_a_relay_that_cant_store_files(
    output: Callable[[], ArtifactSource],
) -> None:
    relay = ManualRelay()
    await launch("worker", network=relay, on_task=lambda task, agent: output())

    await relay.deliver(PROPOSAL.model_copy(update={"sender": "client"}))

    await wait_until(lambda: relay.sent[-1].type == "task.fail")
    failure = relay.sent[-1]
    assert isinstance(failure, FailEnvelope)
    assert "doesn't store files" in failure.error
    assert list_artifact_envelopes(relay.sent) == []


async def test_stops_uploading_and_sends_nothing_once_the_task_is_canceled() -> None:
    signals: list[Signal] = []

    async def upload(file: File, signal: Signal | None = None) -> str:
        assert signal is not None
        signals.append(signal)

        raise await signal.wait()

    relay = ExtendedRelay(MemoryRelay(), upload=upload)
    await launch(
        "worker", network=relay, on_task=lambda task, agent: File(b"x", "x.bin")
    )
    client = await join(relay, card("client"))
    await client.connection.send(PROPOSAL)
    await wait_until(lambda: len(signals) == 1)

    await client.connection.send(CancelEnvelope(id="c", to="worker", task_id="p1"))

    await wait_until(lambda: signals[0].aborted)
    await sleep(0.01)
    assert list_artifact_envelopes(client.inbox) == []
    assert "task.fail" not in [envelope.type for envelope in client.inbox]


UNLINKED = ArtifactEnvelope(
    sender="bob",
    to="alice",
    task_id="p",
    id="c1",
    artifact_id="report",
    kind="file",
    name="report.csv",
    mime_type="text/csv",
    chunk="",
    last=True,
)


def construct_stored(url: str) -> ArtifactEnvelope:
    return UNLINKED.model_copy(update={"url": url})


async def test_downloads_a_file_a_relay_replays_by_its_url() -> None:
    task, relay = await propose_to_bob("Export")

    await relay.deliver(construct_stored(CSV_URL))
    await relay.deliver(COMPLETE)

    events = await collect(task.events())

    [finished] = events
    assert isinstance(finished, ArtifactEvent)
    assert await get_file(finished.artifact) == File(b"a,b", "report.csv", "text/csv")


async def test_fails_a_file_a_relay_sends_without_a_link_to_it() -> None:
    task, relay = await propose_to_bob("Export")

    await relay.deliver(UNLINKED)
    await relay.deliver(COMPLETE)

    with pytest.raises(
        AgentJamError,
        match=r"^File artifact report arrived without a link to the stored file$",
    ):
        await task.result()


@respx.mock
async def test_downloads_a_replayed_file_only_once_read() -> None:
    task, relay = await propose_to_bob("Export")
    route = respx.get(BLOB_URL).respond(200, content=b"a,b")

    await relay.deliver(construct_stored(BLOB_URL))
    await relay.deliver(COMPLETE)
    [received] = await task.result()

    assert not route.called
    assert (await get_file(received)).data == b"a,b"


@respx.mock
async def test_fails_to_read_a_replayed_file_that_cant_be_downloaded() -> None:
    task, relay = await propose_to_bob("Export")
    respx.get(BLOB_URL).respond(404)

    await relay.deliver(construct_stored(BLOB_URL))
    await relay.deliver(COMPLETE)
    [received] = await task.result()

    with pytest.raises(
        AgentJamError,
        match=r"^Couldn't download file report\.csv: storage answered with 404$",
    ):
        await get_file(received)
