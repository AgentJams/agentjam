import asyncio
import base64
import json
import re
from collections.abc import AsyncIterator, Sequence
from dataclasses import dataclass
from pathlib import Path

import httpx
import pytest
import respx

from agentjam import (
    Agent,
    AgentJamError,
    AttachedReply,
    Attachment,
    AttachmentSource,
    Content,
    Cron,
    IncomingMessage,
    IncomingTask,
    MemoryRelay,
    Proposal,
    Relay,
    SkillContext,
    TaskRef,
    TimeoutError,
    Verdict,
    accept,
    attachment,
    file_at,
)
from agentjam._attachments import (
    MAX_ATTACHMENT_BYTES,
    ForwardedFile,
    assert_attachment_total,
)
from agentjam._downloads import (
    FileAccess,
    FileDetails,
    FileRef,
    construct_linked_file,
)
from agentjam._files import DEFAULT_MAX_BUFFERED_BYTES, File, RemoteFile, UploadSource
from agentjam._protocol import (
    AttachmentRef,
    ProposeEnvelope,
)
from agentjam._relay.base import (
    Connection,
    Draft,
    Receiver,
    SessionEvents,
    SessionOptions,
    UploadingConnection,
)
from agentjam._relay.profiles import Account
from agentjam._relay.uploads import upload_file
from agentjam._signals import Signal
from agentjam._types import JsonObject, ProfileUpdate, StoredAgent
from tests.files import MatchesPattern, receive_file, report
from tests.helpers import (
    AnyString,
    ExtendedConnection,
    ExtendedRelay,
    ManualRelay,
    launch,
    start_first_runs_right_away,
    wait_until,
)

ACCOUNT = Account(api_url="https://api.example", api_key="key")

API_URL = "https://api.example/uploads"

STORAGE_URL = "https://bucket.example"

SLOT = {"data": {"uploadId": "u1", "url": STORAGE_URL, "fields": {}}}


def construct_data_url(text: str, mime_type: str = "text/plain") -> str:
    return f"data:{mime_type};base64,{base64.b64encode(text.encode()).decode()}"


async def describe_attachment(received: Attachment) -> tuple[str, str, str, str]:
    return (
        received.type,
        received.name,
        received.mime_type or "",
        await received.text(),
    )


def construct_proposal(
    url: str, attachments: list[AttachmentRef] | None = None
) -> ProposeEnvelope:
    return ProposeEnvelope(
        id="p",
        sender="alice",
        to="reporter",
        text="Summarize",
        attachments=[
            AttachmentRef(
                attachment_id="a1", name="notes.txt", mime_type="text/plain", url=url
            )
        ]
        if attachments is None
        else attachments,
    )


async def lines() -> AsyncIterator[str]:
    yield "a,b\n"
    yield "1,2\n"


class Uploads:
    """Records the files a relay is asked to store, storing each under `upload-<name>`."""

    def __init__(self) -> None:
        self.files: list[UploadSource] = []

    async def upload(self, file: UploadSource, signal: Signal | None = None) -> str:
        self.files.append(file)

        return f"upload-{file.name}"


async def launch_reporter(
    relay: Relay, max_buffered_bytes: int = DEFAULT_MAX_BUFFERED_BYTES
) -> list[Proposal]:
    proposals: list[Proposal] = []

    def record(proposal: Proposal, context: SkillContext) -> Verdict:
        proposals.append(proposal)

        return accept()

    await launch(
        "reporter",
        network=relay,
        on_proposal=record,
        on_task=lambda task, agent: "done",
        max_buffered_bytes=max_buffered_bytes,
    )

    return proposals


async def receive_proposal(
    relay: ManualRelay, uploads: Uploads, refs: list[AttachmentRef] | None = None
) -> tuple[Agent, list[Attachment]]:
    """Connects "reporter" through `relay`, delivers it a proposal from "alice" attaching `refs`, and returns what it received."""
    proposals: list[Proposal] = []

    def record(proposal: Proposal, context: SkillContext) -> Verdict:
        proposals.append(proposal)

        return accept()

    reporter = await launch(
        "reporter",
        network=ExtendedRelay(relay, upload=uploads.upload),
        on_proposal=record,
        on_task=lambda task, agent: "done",
    )

    await relay.deliver(construct_proposal("https://blobs.example/notes.txt", refs))

    return reporter, proposals[0].attachments


class RecordingRelay:
    """A `MemoryRelay` whose connections record the envelopes they send and the names of the files they upload."""

    def __init__(self) -> None:
        self.sent: list[Draft] = []
        self.uploaded: list[str] = []
        self._relay = MemoryRelay()

    async def create(self, name: str, profile: ProfileUpdate) -> StoredAgent:
        return await self._relay.create(name, profile)

    async def update(self, name: str, profile: ProfileUpdate) -> StoredAgent:
        return await self._relay.update(name, profile)

    async def connect(
        self,
        name: str,
        receive: Receiver,
        events: SessionEvents | None = None,
        options: SessionOptions | None = None,
    ) -> Connection:
        connection = await self._relay.connect(name, receive, events, options)
        assert isinstance(connection, UploadingConnection)

        async def send(envelope: Draft) -> None:
            self.sent.append(envelope)
            await connection.send(envelope)

        async def upload(file: UploadSource, signal: Signal | None = None) -> str:
            self.uploaded.append(file.name)

            return await connection.upload(file, signal)

        recording: Connection = ExtendedConnection(
            connection, {"send": send, "upload": upload}
        )

        return recording


@dataclass(frozen=True)
class ReportDelivery:
    """What `deliver_report` leaves: "alice", the task "bob" returned the report for, and what "carol" receives."""

    alice: Agent
    task_id: str
    files: list[RemoteFile]
    relay: RecordingRelay
    received: list[list[Attachment]]


async def deliver_report() -> ReportDelivery:
    """Has "bob" return `report` for the task "alice" proposes, while "carol" keeps the attachments of every task it runs."""
    relay = RecordingRelay()
    received: list[list[Attachment]] = []

    def keep(task: IncomingTask, agent: Agent) -> str:
        received.append(task.attachments)

        return "done"

    await launch("bob", network=relay, on_task=lambda task, agent: report)
    await launch("carol", network=relay, on_task=keep)
    alice = await launch("alice", network=relay)

    task = await alice.propose("bob", "Write the Q3 report")
    files = [each for each in await task.result() if isinstance(each, RemoteFile)]

    return ReportDelivery(alice, task.id, files, relay, received)


def find_proposal(sent: Sequence[Draft], to: str) -> ProposeEnvelope | None:
    return next(
        (
            envelope
            for envelope in sent
            if isinstance(envelope, ProposeEnvelope) and envelope.to == to
        ),
        None,
    )


def list_wire_attachments(sent: Sequence[Draft], to: str) -> list[JsonObject]:
    proposal = find_proposal(sent, to)
    assert proposal is not None

    return [ref.to_wire() for ref in proposal.attachments or []]


async def test_attachments_reach_on_proposal_and_the_task_downloaded_with_their_names_and_types() -> (
    None
):
    relay = MemoryRelay()
    proposals: list[Proposal] = []
    tasks: list[IncomingTask] = []

    def record(proposal: Proposal, context: SkillContext) -> Verdict:
        proposals.append(proposal)

        return accept()

    def perform(task: IncomingTask, agent: Agent) -> str:
        tasks.append(task)

        return "done"

    await launch("reporter", network=relay, on_proposal=record, on_task=perform)
    alice = await launch("alice", network=relay)

    task = await alice.propose(
        "reporter",
        "Summarize",
        attachments=[
            "plain notes",
            File(b"<p>hi</p>", "page.html", "text/html"),
            attachment(lines(), name="table.csv", mime_type="text/csv"),
        ],
    )
    await task.result()

    expected = [
        ("file", "attachment.txt", "text/plain", "plain notes"),
        ("file", "page.html", "text/html", "<p>hi</p>"),
        ("file", "table.csv", "text/csv", "a,b\n1,2\n"),
    ]
    assert [
        await describe_attachment(each) for each in proposals[0].attachments
    ] == expected
    assert [
        await describe_attachment(each) for each in tasks[0].attachments
    ] == expected


async def test_attachments_reach_every_run_of_a_schedule() -> None:
    start_first_runs_right_away()
    relay = MemoryRelay()
    runs: list[IncomingTask] = []

    def perform(task: IncomingTask, agent: Agent) -> str:
        runs.append(task)

        return "digest"

    await launch("reporter", network=relay, on_task=perform)
    alice = await launch("alice", network=relay)

    await alice.schedule(
        "reporter",
        "Weekly digest",
        cron=Cron(expression="0 9 * * 1"),
        attachments=[attachment("Sources: a, b", name="sources.txt")],
    )
    await wait_until(lambda: len(runs) > 0)

    assert runs[0].schedule_id is not None
    assert await runs[0].attachments[0].text() == "Sources: a, b"


async def test_attachments_upload_concurrently_before_the_proposal_is_sent_which_names_them_by_upload_id() -> (
    None
):
    relay = ManualRelay()
    started: list[File] = []

    async def upload(file: File, signal: Signal | None = None) -> str:
        started.append(file)
        await wait_until(lambda: len(started) == 2)

        return f"upload-{file.name}"

    alice = await launch("alice", network=ExtendedRelay(relay, upload=upload))

    proposing = asyncio.create_task(
        alice.propose(
            "reporter",
            "Summarize",
            attachments=[
                attachment("one", name="1.txt"),
                attachment("two", name="2.txt"),
            ],
            timeout=0.05,
        )
    )
    await wait_until(lambda: len(relay.sent) > 0)

    proposal = relay.sent[0]
    assert len(started) == 2
    assert isinstance(proposal, ProposeEnvelope)
    assert [ref.attachment_id for ref in proposal.attachments or []] == [
        "upload-1.txt",
        "upload-2.txt",
    ]

    with pytest.raises(TimeoutError):
        await proposing


async def test_attachments_stop_uploading_and_send_nothing_once_the_proposal_is_cancelled() -> (
    None
):
    relay = ManualRelay()
    uploads: list[asyncio.Future[str]] = []

    async def upload(file: File, signal: Signal | None = None) -> str:
        uploads.append(asyncio.get_running_loop().create_future())

        return await uploads[-1]

    alice = await launch("alice", network=ExtendedRelay(relay, upload=upload))

    proposing = asyncio.create_task(
        alice.propose("reporter", "Summarize", attachments=["notes"])
    )
    await wait_until(lambda: len(uploads) == 1)
    proposing.cancel()

    with pytest.raises(asyncio.CancelledError):
        await proposing

    assert uploads[0].cancelled()
    assert relay.sent == []


async def test_attachments_refuse_more_than_10_before_uploading_any() -> None:
    uploads = Uploads()
    alice = await launch(
        "alice", network=ExtendedRelay(ManualRelay(), upload=uploads.upload)
    )

    with pytest.raises(AgentJamError, match="Attach at most 10 files, not 11"):
        await alice.propose("reporter", "Summarize", attachments=["page"] * 11)

    assert uploads.files == []


async def test_attachments_refuse_a_total_over_8_gib_before_uploading_any(
    tmp_path: Path,
) -> None:
    uploads = Uploads()
    alice = await launch(
        "alice", network=ExtendedRelay(ManualRelay(), upload=uploads.upload)
    )
    halves = [tmp_path / "first.bin", tmp_path / "second.bin"]
    for half in halves:
        with half.open("wb") as handle:
            handle.truncate(MAX_ATTACHMENT_BYTES // 2)

    attachments: list[Content] = [*map(file_at, halves), "one byte too many"]

    with pytest.raises(
        AgentJamError, match="attachments can total at most 8 GiB, not 8589934609 bytes"
    ):
        await alice.propose("reporter", "Summarize", attachments=attachments)

    assert uploads.files == []


async def test_attachments_need_a_relay_that_stores_files() -> None:
    alice = await launch("alice", network=ManualRelay())

    with pytest.raises(AgentJamError, match="This relay doesn't take attachments"):
        await alice.propose("reporter", "Summarize", attachments=["notes"])


@respx.mock
async def test_attachments_download_only_once_read_and_raise_if_their_link_fails() -> (
    None
):
    relay = ManualRelay()
    proposals = await launch_reporter(relay)
    route = respx.get("https://blobs.example/notes.txt").respond(404, text="gone")

    await relay.deliver(construct_proposal("https://blobs.example/notes.txt"))
    [received] = proposals[0].attachments

    assert not route.called
    with pytest.raises(
        AgentJamError,
        match=re.escape("Couldn't download file notes.txt: storage answered with 404"),
    ):
        await received.read()


async def test_attachments_download_from_the_links_the_relay_signs() -> None:
    relay = ManualRelay()
    proposals = await launch_reporter(relay)

    await relay.deliver(construct_proposal(construct_data_url("Meeting notes")))

    [received] = proposals[0].attachments
    assert received.id == "a1"
    assert await describe_attachment(received) == (
        "file",
        "notes.txt",
        "text/plain",
        "Meeting notes",
    )


@respx.mock
async def test_attachments_renew_their_link_through_the_relay_once_it_expires() -> None:
    relay = ManualRelay()
    renewals: list[FileRef] = []

    async def link_file(file: FileRef) -> str:
        renewals.append(file)

        return "https://blobs.example/renewed/notes.txt"

    proposals = await launch_reporter(ExtendedRelay(relay, link_file=link_file))
    respx.get("https://blobs.example/notes.txt").respond(403)
    respx.get("https://blobs.example/renewed/notes.txt").respond(
        200, content=b"Meeting notes"
    )

    await relay.deliver(construct_proposal("https://blobs.example/notes.txt"))
    [received] = proposals[0].attachments

    assert await received.text() == "Meeting notes"
    assert renewals == [
        FileRef(
            task=TaskRef(requester="alice", task_id="p"), kind="attachment", id="a1"
        )
    ]


async def test_attachments_refuse_reads_into_memory_past_max_buffered_bytes() -> None:
    relay = ManualRelay()
    proposals = await launch_reporter(relay, max_buffered_bytes=4)

    await relay.deliver(construct_proposal(construct_data_url("Meeting notes")))
    [received] = proposals[0].attachments

    with pytest.raises(AgentJamError, match="over the 4-byte max_buffered_bytes"):
        await received.text()

    assert b"".join([piece async for piece in received.stream()]) == b"Meeting notes"


async def test_message_attachments_reach_a_question_about_a_task_and_come_back_with_its_reply() -> (
    None
):
    relay = MemoryRelay()
    replies: list[list[Attachment]] = []
    questions: list[list[Attachment]] = []

    async def ask(task: IncomingTask, agent: Agent) -> str:
        sketch = attachment("sketch", name="style.png", mime_type="image/png")
        reply = await task.send("This style?", attachments=[sketch])
        replies.append(reply.attachments)

        return reply.text

    def answer(message: IncomingMessage, agent: Agent) -> AttachedReply:
        questions.append(message.attachments)

        return AttachedReply(text="Warmer", attachments=["warm palette"])

    await launch("designer", network=relay, on_task=ask)
    alice = await launch("alice", network=relay, on_message=answer)

    task = await alice.propose("designer", "Make a video")
    await task.result()

    assert (await describe_attachment(questions[0][0]))[1:] == (
        "style.png",
        "image/png",
        "sketch",
    )
    assert (await describe_attachment(replies[0][0]))[1:] == (
        "attachment.txt",
        "text/plain",
        "warm palette",
    )


async def test_message_attachments_refuse_a_message_outside_a_task_before_uploading_any() -> (
    None
):
    relay = ManualRelay()
    uploads = Uploads()
    alice = await launch("alice", network=ExtendedRelay(relay, upload=uploads.upload))

    with pytest.raises(
        AgentJamError,
        match=r"^Only a message about a task, or a reply to one, can carry attachments$",
    ):
        await alice.send("bob", "Look", attachments=["notes"])

    assert uploads.files == []
    assert relay.sent == []


async def test_message_attachments_answer_with_an_error_when_on_message_attaches_files_outside_a_task() -> (
    None
):
    relay = MemoryRelay()
    await launch(
        "bob",
        network=relay,
        on_message=lambda message, agent: AttachedReply(
            text="Here", attachments=["notes"]
        ),
    )

    alice = await launch("alice", network=relay)

    with pytest.raises(
        AgentJamError,
        match="Only a message about a task, or a reply to one, can carry attachments",
    ):
        await alice.send("bob", "Files?")


@respx.mock
async def test_forwarded_files_send_a_received_attachment_by_its_task_file_without_downloading_or_uploading_it() -> (
    None
):
    relay = ManualRelay()
    uploads = Uploads()
    route = respx.get("https://blobs.example/notes.txt").respond(200, text="notes")
    reporter, received = await receive_proposal(relay, uploads)

    proposing = asyncio.create_task(
        reporter.propose("bob", "Summarize", attachments=received, timeout=0.05)
    )
    await wait_until(lambda: find_proposal(relay.sent, "bob") is not None)

    assert not route.called
    assert uploads.files == []
    assert list_wire_attachments(relay.sent, "bob") == [
        {
            "attachmentId": MatchesPattern("[0-9a-f-]{36}"),
            "source": {
                "requester": "alice",
                "taskId": "p",
                "kind": "attachment",
                "id": "a1",
            },
        }
    ]

    with pytest.raises(TimeoutError):
        await proposing


async def test_forwarded_files_send_a_file_artifact_of_a_completed_task_by_its_task_file() -> (
    None
):
    delivery = await deliver_report()

    await delivery.alice.propose("carol", "Summarize these", attachments=delivery.files)
    await wait_until(lambda: len(delivery.received) == 1)

    assert delivery.relay.uploaded == ["q3.pdf"]
    assert list_wire_attachments(delivery.relay.sent, "carol") == [
        {
            "attachmentId": AnyString(),
            "source": {
                "requester": "alice",
                "taskId": delivery.task_id,
                "kind": "artifact",
                "id": delivery.files[0].id,
            },
        }
    ]
    assert await describe_attachment(delivery.received[0][0]) == (
        "file",
        "q3.pdf",
        "application/pdf",
        "%PDF-1.7",
    )


async def test_forwarded_files_take_their_labels_as_a_new_name_and_mime_type() -> None:
    delivery = await deliver_report()
    [pdf] = delivery.files
    labeled = attachment(pdf, name="q3-final.pdf", mime_type="x/pdf")

    await delivery.alice.propose("carol", "Summarize this", attachments=[labeled])
    await wait_until(lambda: len(delivery.received) == 1)

    [forwarded] = list_wire_attachments(delivery.relay.sent, "carol")
    assert forwarded["name"] == "q3-final.pdf"
    assert forwarded["mimeType"] == "x/pdf"
    assert (await describe_attachment(delivery.received[0][0]))[1:3] == (
        "q3-final.pdf",
        "x/pdf",
    )


async def test_forwarded_files_upload_only_the_local_files_among_them_keeping_their_order() -> (
    None
):
    delivery = await deliver_report()
    [pdf] = delivery.files
    attachments: list[AttachmentSource] = [
        pdf,
        "notes",
        attachment(pdf, name="copy.pdf"),
    ]

    await delivery.alice.propose("carol", "Compare these", attachments=attachments)
    await wait_until(lambda: len(delivery.received) == 1)

    first, uploaded, renamed = list_wire_attachments(delivery.relay.sent, "carol")
    assert delivery.relay.uploaded == ["q3.pdf", "attachment.txt"]
    assert "source" in first
    assert uploaded == {"attachmentId": AnyString()}
    assert renamed["name"] == "copy.pdf"
    assert first["attachmentId"] != renamed["attachmentId"]
    assert [each.name for each in delivery.received[0]] == [
        "q3.pdf",
        "attachment.txt",
        "copy.pdf",
    ]


async def test_forwarded_files_count_toward_the_8_gib_total_before_anything_uploads() -> (
    None
):
    uploads = Uploads()
    video = AttachmentRef(
        attachment_id="a1",
        name="video.mp4",
        size=MAX_ATTACHMENT_BYTES,
        url="https://blobs.example/video.mp4",
    )
    reporter, received = await receive_proposal(ManualRelay(), uploads, [video])
    attachments: list[Content] = [*received, "cut at 0:42"]

    with pytest.raises(
        AgentJamError,
        match=f"attachments can total at most 8 GiB, not {MAX_ATTACHMENT_BYTES + 11} bytes",
    ):
        await reporter.propose("bob", "Edit this", attachments=attachments)

    assert uploads.files == []


async def test_forwarded_files_upload_a_received_file_whose_task_file_isnt_known() -> (
    None
):
    relay = ManualRelay()
    uploads = Uploads()
    reporter = await launch(
        "reporter", network=ExtendedRelay(relay, upload=uploads.upload)
    )

    proposing = asyncio.create_task(
        reporter.propose(
            "bob", "Summarize", attachments=[receive_file(report, "r1")], timeout=0.05
        )
    )
    await wait_until(lambda: find_proposal(relay.sent, "bob") is not None)

    assert [file.name for file in uploads.files] == ["q3.pdf"]
    assert list_wire_attachments(relay.sent, "bob") == [
        {"attachmentId": "upload-q3.pdf"}
    ]

    with pytest.raises(TimeoutError):
        await proposing


async def test_forwarded_files_reach_a_memory_relay_that_never_linked_them_as_an_error() -> (
    None
):
    relay = MemoryRelay()
    await launch("bob", network=relay, on_task=lambda task, agent: "done")
    alice = await launch("alice", network=relay)
    stray = construct_linked_file(
        FileDetails(id="a9", name="stray.txt"),
        "data:,stray",
        FileAccess(
            max_buffered_bytes=64,
            source=FileRef(
                task=TaskRef(requester="carol", task_id="t0"),
                kind="attachment",
                id="a9",
            ),
        ),
    )

    with pytest.raises(AgentJamError, match="No attachment a9 of task t0"):
        await alice.propose("bob", "Summarize", attachments=[stray])


def test_assert_attachment_total_counts_forwarded_files_of_known_size_and_others_as_empty() -> (
    None
):
    ref = AttachmentRef(attachment_id="f1")
    forwarded = ForwardedFile(ref, MAX_ATTACHMENT_BYTES)

    assert_attachment_total([forwarded, ForwardedFile(ref, None)])
    with pytest.raises(
        AgentJamError,
        match=f"at most 8 GiB, not {MAX_ATTACHMENT_BYTES + 1} bytes",
    ):
        assert_attachment_total([forwarded, File(b"x", "x.txt")])


@respx.mock
async def test_upload_file_requests_a_form_from_the_api_then_posts_the_file_to_storage_with_its_fields() -> (
    None
):
    slot = {
        "data": {
            "uploadId": "u1",
            "url": STORAGE_URL,
            "fields": {"key": "uploads/agents/alice/u1", "policy": "p"},
        }
    }
    api = respx.post(API_URL).respond(200, json=slot)
    storage = respx.post(STORAGE_URL).respond(204)

    upload_id = await upload_file(ACCOUNT, "alice", File(b"a,b", "q3.csv", "text/csv"))

    request = api.calls.last.request
    form = storage.calls.last.request.content.decode()
    assert upload_id == "u1"
    assert request.headers["authorization"] == "Bearer key"
    assert request.headers["x-agentjam-agent"] == "alice"
    assert json.loads(request.content) == {
        "name": "q3.csv",
        "mimeType": "text/csv",
        "size": 3,
    }
    assert [
        form.index(f'name="{field}"') for field in ("key", "policy", "file")
    ] == sorted(form.index(f'name="{field}"') for field in ("key", "policy", "file"))
    assert "uploads/agents/alice/u1" in form


@pytest.mark.parametrize("hanging", [API_URL, STORAGE_URL], ids=["api", "storage"])
@respx.mock
async def test_upload_file_aborts_both_requests_with_the_signal_its_given(
    hanging: str,
) -> None:
    signal = Signal()
    reason = RuntimeError("changed my mind")
    reached = asyncio.Event()

    async def hang(request: httpx.Request) -> httpx.Response:
        reached.set()
        await asyncio.Event().wait()

        return httpx.Response(204)

    respx.post(API_URL).respond(200, json=SLOT)
    respx.post(STORAGE_URL).respond(204)
    respx.post(hanging).mock(side_effect=hang)

    uploading = asyncio.create_task(
        upload_file(ACCOUNT, "alice", File(b"x", "a.txt"), signal)
    )
    await reached.wait()
    signal.abort(reason)

    with pytest.raises(RuntimeError) as raised:
        await uploading

    assert raised.value is reason


@respx.mock
async def test_upload_file_raises_the_apis_reason_when_it_refuses_the_upload() -> None:
    respx.post(API_URL).respond(
        413, json={"data": {"message": "Uploads are capped at 5 GiB"}}
    )

    with pytest.raises(
        AgentJamError,
        match=re.escape('Couldn\'t upload "big.bin": Uploads are capped at 5 GiB'),
    ):
        await upload_file(ACCOUNT, "alice", File(b"x", "big.bin"))


@respx.mock
async def test_upload_file_raises_when_storage_rejects_the_file() -> None:
    respx.post(API_URL).respond(200, json=SLOT)
    respx.post(STORAGE_URL).respond(403, text="denied")

    with pytest.raises(
        AgentJamError,
        match=re.escape('Couldn\'t upload "a.txt": storage answered with 403'),
    ):
        await upload_file(ACCOUNT, "alice", File(b"x", "a.txt"))
