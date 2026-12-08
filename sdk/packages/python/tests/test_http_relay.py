import asyncio
import json
import os
import shutil
import subprocess
from collections.abc import AsyncIterator, Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx
import pytest
import respx

from agentjam import (
    ActionRequest,
    Agent,
    AgentExistsError,
    AgentJamError,
    AgentNotFoundError,
    ConnectionRevokedError,
    HttpRelay,
    IncomingTask,
    OAuthConnection,
    Skill,
    TaskRef,
    artifact,
    attachment,
    connect,
)
from agentjam._downloads import TextRef
from agentjam._files import File, RemoteFile, StreamedFile
from agentjam._protocol import (
    AcceptEnvelope,
    ArtifactEnvelope,
    CompleteEnvelope,
    DeliveredEnvelope,
    DisconnectEnvelope,
    MessageEnvelope,
    ProposeEnvelope,
)
from agentjam._relay.base import (
    SecretGrant,
    SessionEvents,
    SessionOptions,
    TextReadingConnection,
)
from agentjam._relay.http import SessionCredentials, Timing
from agentjam._relay.streams import EventParser, StreamEvent
from agentjam._signals import Signal
from agentjam._types import (
    Account,
    AgentCard,
    AgentQuery,
    ConnectionHolder,
    HistoryPage,
    HistoryQuery,
    PastTask,
    ProfileUpdate,
    RecappedText,
    StoredAgent,
)
from agentjam.google import google_connection
from tests.credentials import read_text
from tests.files import report
from tests.helpers import card, construct_id_token, join, launch, wait_until

URL = "http://relay.test"

GMAIL = "https://www.googleapis.com/auth/gmail.readonly"

RELAY_BIN = Path(__file__).resolve().parents[2] / "js" / "dist" / "bin.js"

GREETER = """
import { create, HttpRelay } from "{index}";

const greeter = await create({
  name: "greeter",
  description: "Greets people by name",
  network: new HttpRelay({ url: process.env.RELAY_URL }),
});

await greeter.connect({ onMessage: (message) => `Hello, ${message.text}!` });
console.log("ready");
"""


def format_event(event: str, data: Any) -> bytes:
    return f"event: {event}\ndata: {json.dumps(data)}\n\n".encode()


CONNECTED = format_event(
    "connected", {"session": "s1", "card": card("alice").to_wire()}
)

MESSAGE = {
    "type": "message",
    "id": "m1",
    "from": "bob",
    "to": "alice",
    "conversationId": "c",
    "text": "hi",
}


async def stream_events(
    *events: bytes, held: asyncio.Event | None = None
) -> AsyncIterator[bytes]:
    for event in events:
        yield event

    if held is not None:
        await held.wait()


def mock_stream(*events: bytes, held: asyncio.Event | None = None) -> respx.Route:
    content = stream_events(*events, held=held)

    return respx.get(f"{URL}/agents/alice/stream").mock(
        return_value=httpx.Response(200, content=content)
    )


def answer_failure(status: int, code: str, message: str) -> httpx.Response:
    return httpx.Response(
        status, json={"type": "failed", "code": code, "message": message}
    )


def read_frame(request: httpx.Request) -> Any:
    return json.loads(request.content)


async def connect_alice(
    relay: HttpRelay,
    events: SessionEvents | None = None,
    options: SessionOptions | None = None,
) -> tuple[Any, list[DeliveredEnvelope]]:
    inbox: list[DeliveredEnvelope] = []

    async def receive(envelope: DeliveredEnvelope) -> None:
        inbox.append(envelope)

    connection = await relay.connect("alice", receive, events, options)

    return connection, inbox


async def bytes_stream() -> AsyncIterator[bytes]:
    yield b"\x01\x02"
    yield b"\x03"


def test_event_parser_gathers_lines_into_events_and_skips_comments() -> None:
    parser = EventParser()
    lines = [": ping", "", "event: deliver", "data: {", "data:}", "", "data: x", ""]

    events = [event for line in lines if (event := parser.read(line))]

    assert events == [
        StreamEvent(event="deliver", data="{\n}"),
        StreamEvent(event="message", data="x"),
    ]


@respx.mock
async def test_http_relay_creates_agents_and_refuses_duplicates() -> None:
    stored = {"card": card("alice").to_wire()}
    route = respx.post(f"{URL}/agents").mock(
        side_effect=[
            httpx.Response(200, json=stored),
            answer_failure(409, "conflict", 'An agent named "alice" already exists'),
        ]
    )
    relay = HttpRelay(f"{URL}/")

    created = await relay.create("alice", ProfileUpdate(description="A user"))
    with pytest.raises(AgentExistsError, match='"alice" already exists'):
        await relay.create("alice", ProfileUpdate())

    assert created == StoredAgent(card=card("alice"))
    assert read_frame(route.calls[0].request) == {
        "name": "alice",
        "profile": {"description": "A user"},
    }


@respx.mock
async def test_http_relay_updates_agents_and_refreshes_the_cards_of_their_connections() -> (
    None
):
    updated = AgentCard(name="alice", description="Updated", skills=[])
    route = respx.patch(f"{URL}/agents/alice").mock(
        return_value=httpx.Response(200, json={"card": updated.to_wire()})
    )
    respx.delete(f"{URL}/sessions/s1").mock(return_value=httpx.Response(204))
    mock_stream(CONNECTED, held=asyncio.Event())
    relay = HttpRelay(URL)
    connection, _ = await connect_alice(relay)

    stored = await relay.update("alice", ProfileUpdate(description="Updated"))

    assert stored == StoredAgent(card=updated)
    assert connection.card == updated
    assert read_frame(route.calls[0].request) == {"profile": {"description": "Updated"}}

    await connection.close()


@respx.mock
async def test_http_relay_cant_reach_a_relay_that_isnt_running() -> None:
    respx.post(f"{URL}/agents").mock(side_effect=httpx.ConnectError("refused"))
    respx.get(f"{URL}/agents/alice/stream").mock(
        side_effect=httpx.ConnectError("refused")
    )
    relay = HttpRelay(URL)

    with pytest.raises(AgentJamError, match=f"Could not reach the relay at {URL}$"):
        await relay.create("alice", ProfileUpdate())

    with pytest.raises(AgentJamError, match=f"Could not reach the relay at {URL}$"):
        await connect_alice(relay)


@respx.mock
async def test_http_relay_refuses_to_connect_an_agent_the_relay_doesnt_store() -> None:
    respx.get(f"{URL}/agents/alice/stream").mock(
        return_value=answer_failure(
            404, "agent_not_found", 'No agent named "alice" exists'
        )
    )

    with pytest.raises(AgentJamError, match='No agent named "alice" exists'):
        await connect_alice(HttpRelay(URL))


@respx.mock
async def test_http_relay_delivers_the_envelopes_its_stream_carries_once_connected() -> (
    None
):
    unreadable = format_event("deliver", {"type": "unknown"})
    unknown = format_event("unknown", {})
    deliver = format_event("deliver", MESSAGE)
    route = mock_stream(
        b": ping\n\n", CONNECTED, unreadable, unknown, deliver, held=asyncio.Event()
    )
    respx.delete(f"{URL}/sessions/s1").mock(return_value=httpx.Response(204))
    options = SessionOptions(instance_id="laptop", messages=False)

    connection, inbox = await connect_alice(HttpRelay(URL), options=options)
    await wait_until(lambda: len(inbox) == 1)

    assert connection.name == "alice"
    assert connection.card == card("alice")
    assert (connection.claim_url, connection.payouts_url) == (None, None)
    assert connection.credentials == SessionCredentials(
        url=URL, session_url=f"{URL}/sessions/s1"
    )
    assert inbox == [MessageEnvelope.model_validate(MESSAGE)]
    assert route.calls[0].request.url.params == httpx.QueryParams(
        {"instanceId": "laptop", "messages": "false"}
    )

    await connection.close()


@respx.mock
async def test_http_connection_raises_the_typed_error_of_a_failed_request() -> None:
    route = respx.post(f"{URL}/sessions/s1/requests").mock(
        return_value=answer_failure(400, "agent_not_found", "ghost isn't connected")
    )
    respx.delete(f"{URL}/sessions/s1").mock(return_value=httpx.Response(204))
    mock_stream(CONNECTED, held=asyncio.Event())
    connection, _ = await connect_alice(HttpRelay(URL))
    message = MessageEnvelope(id="m1", to="ghost", conversation_id="c", text="hi")

    with pytest.raises(AgentNotFoundError):
        await connection.send(message)

    assert read_frame(route.calls[0].request) == {
        "type": "send",
        "ref": "1",
        "envelope": message.to_wire(),
    }

    await connection.close()


@respx.mock
async def test_http_connection_sends_one_request_at_a_time_in_order() -> None:
    steps: list[str] = []

    async def answer(request: httpx.Request) -> httpx.Response:
        frame = read_frame(request)
        steps.append(f"start {frame['envelope']['id']}")
        await asyncio.sleep(0.01 if frame["envelope"]["id"] == "1" else 0)
        steps.append(f"end {frame['envelope']['id']}")

        return httpx.Response(200, json={"type": "sent", "ref": frame["ref"]})

    respx.post(f"{URL}/sessions/s1/requests").mock(side_effect=answer)
    respx.delete(f"{URL}/sessions/s1").mock(return_value=httpx.Response(204))
    mock_stream(CONNECTED, held=asyncio.Event())
    connection, _ = await connect_alice(HttpRelay(URL))
    messages = [
        MessageEnvelope(id=id, to="bob", conversation_id="c", text=id)
        for id in ["1", "2", "3"]
    ]

    await asyncio.gather(*(connection.send(message) for message in messages))

    assert steps == ["start 1", "end 1", "start 2", "end 2", "start 3", "end 3"]

    await connection.close()


@respx.mock
async def test_http_connection_finds_recalls_lists_and_reads_through_the_relay() -> (
    None
):
    recap = {
        "taskId": "t1",
        "requester": "bob",
        "text": "Logo",
        "status": "completed",
        "updates": [],
        "artifacts": [],
        "history": [],
        "createdAt": "2026-01-05T08:00:00.000Z",
    }
    past = {
        "requester": "bob",
        "taskId": "t1",
        "status": "completed",
        "hasResult": True,
        "createdAt": "2026-01-05T08:00:00.000Z",
    }
    answers: dict[str, dict[str, Any]] = {
        "find": {"type": "found", "cards": [card("bob").to_wire()]},
        "recall": {"type": "recalled", "task": recap},
        "history": {"type": "chronicled", "tasks": [past], "next": "c2"},
    }

    def answer(request: httpx.Request) -> httpx.Response:
        frame = read_frame(request)

        return httpx.Response(200, json={**answers[frame["type"]], "ref": frame["ref"]})

    requests = respx.post(f"{URL}/sessions/s1/requests").mock(side_effect=answer)
    texts = respx.post(f"{URL}/sessions/s1/texts").mock(
        return_value=httpx.Response(200, json={"text": "A long brief"})
    )
    respx.delete(f"{URL}/sessions/s1").mock(return_value=httpx.Response(204))
    mock_stream(CONNECTED, held=asyncio.Event())
    connection, _ = await connect_alice(HttpRelay(URL))
    task = TaskRef(requester="bob", task_id="t1")

    found = await connection.find(AgentQuery(skill="logo"))
    recalled = await connection.recall(task)
    history = await connection.history(task, HistoryQuery(limit=1))
    text = await connection.read_text(TextRef(task=task, artifact_id="brief"))

    assert found == [card("bob")]
    assert recalled.task_id == "t1"
    assert history == HistoryPage(
        tasks=[PastTask.model_validate({**past, "id": "t1"})], next="c2"
    )
    assert text == "A long brief"
    assert [read_frame(call.request) for call in requests.calls] == [
        {"type": "find", "ref": "1", "query": {"skill": "logo"}},
        {"type": "recall", "ref": "2", "task": task.to_wire()},
        {
            "type": "history",
            "ref": "3",
            "anchor": task.to_wire(),
            "query": {"limit": 1},
        },
    ]
    assert read_frame(texts.calls[0].request) == {
        "requester": "bob",
        "taskId": "t1",
        "artifactId": "brief",
    }

    await connection.close()


@respx.mock
async def test_http_connection_uploads_sized_and_streamed_files() -> None:
    route = respx.post(f"{URL}/sessions/s1/uploads").mock(
        side_effect=[
            httpx.Response(200, json={"uploadId": "u1"}),
            httpx.Response(200, json={"uploadId": "u2"}),
        ]
    )
    respx.delete(f"{URL}/sessions/s1").mock(return_value=httpx.Response(204))
    mock_stream(CONNECTED, held=asyncio.Event())
    connection, _ = await connect_alice(HttpRelay(URL))
    streamed = StreamedFile(name="data.bin", mime_type="", stream=bytes_stream())

    uploads = [await connection.upload(report), await connection.upload(streamed)]

    assert uploads == ["u1", "u2"]
    assert [
        (dict(call.request.url.params), call.request.content) for call in route.calls
    ] == [
        ({"name": "q3.pdf", "type": "application/pdf"}, b"%PDF-1.7"),
        ({"name": "data.bin", "type": ""}, b"\x01\x02\x03"),
    ]

    await connection.close()


@respx.mock
async def test_http_connection_stops_uploading_once_the_signal_aborts() -> None:
    respx.delete(f"{URL}/sessions/s1").mock(return_value=httpx.Response(204))
    mock_stream(CONNECTED, held=asyncio.Event())
    connection, _ = await connect_alice(HttpRelay(URL))
    signal = Signal()
    signal.abort(AgentJamError("Stopped"))

    with pytest.raises(AgentJamError, match="Stopped"):
        await connection.upload(File(b"x", "x.txt"), signal)

    await connection.close()


@respx.mock
async def test_http_connection_closes_its_session_and_refuses_later_requests() -> None:
    route = respx.delete(f"{URL}/sessions/s1").mock(
        side_effect=httpx.ConnectError("refused")
    )
    mock_stream(CONNECTED, held=asyncio.Event())
    errors: list[AgentJamError] = []
    connection, _ = await connect_alice(
        HttpRelay(URL), SessionEvents(on_error=errors.append)
    )

    await connection.close()
    await connection.close()

    with pytest.raises(AgentJamError, match='The connection for "alice" is closed'):
        await connection.find(AgentQuery())

    with pytest.raises(AgentJamError, match='The connection for "alice" is closed'):
        await connection.read_text(
            TextRef(task=TaskRef(requester="a", task_id="t"), artifact_id="x")
        )

    assert route.call_count == 1
    assert errors == []


@respx.mock
async def test_http_connection_reports_a_lost_session_once_its_stream_ends() -> None:
    mock_stream(CONNECTED)
    errors: list[AgentJamError] = []
    lost = f'The relay at {URL} ended the session of "alice"'

    connection, _ = await connect_alice(
        HttpRelay(URL), SessionEvents(on_error=errors.append)
    )
    await wait_until(lambda: len(errors) == 1)

    assert str(errors[0]) == lost
    with pytest.raises(AgentJamError, match=lost):
        await connection.find(AgentQuery())


@respx.mock
async def test_http_relay_refuses_to_connect_once_the_stream_ends_before_connecting() -> (
    None
):
    mock_stream()

    with pytest.raises(AgentJamError, match='ended the session of "alice"'):
        await connect_alice(HttpRelay(URL))


@respx.mock
async def test_http_connection_reports_a_lost_session_once_pings_stop() -> None:
    held = asyncio.Event()
    mock_stream(CONNECTED, held=held)
    errors: list[AgentJamError] = []
    relay = HttpRelay(URL, _timing=Timing(heartbeat_timeout=0.05))

    await connect_alice(relay, SessionEvents(on_error=errors.append))
    await wait_until(lambda: len(errors) == 1)

    assert str(errors[0]) == f"The relay at {URL} stopped responding"

    held.set()


@dataclass(frozen=True, kw_only=True)
class ServedRelay:
    url: str
    process: subprocess.Popen[str]


@pytest.fixture
def served() -> Iterator[ServedRelay]:
    """Serves a fresh relay from the built JS SDK, skipping locally when Node or the build is missing."""
    node = shutil.which("node")
    if node is None or not RELAY_BIN.exists():
        if os.environ.get("CI"):
            pytest.fail("CI builds packages/js and installs Node to test HttpRelay")

        pytest.skip("Build packages/js with Node installed to test HttpRelay")

    process = subprocess.Popen(
        [node, str(RELAY_BIN), "relay", "--port", "0"],
        stdout=subprocess.PIPE,
        text=True,
    )
    assert process.stdout is not None
    line = process.stdout.readline()
    url = line.removeprefix("AgentJam relay listening at ").strip()

    yield ServedRelay(url=url, process=process)

    process.terminate()
    process.wait()
    process.stdout.close()


@pytest.fixture
def greeter(served: ServedRelay) -> Iterator[None]:
    """Connects a JS greeter to the relay from another process."""
    node = shutil.which("node")
    assert node is not None
    script = GREETER.replace("{index}", (RELAY_BIN.parent / "index.js").as_uri())
    process = subprocess.Popen(
        [node, "--input-type=module", "-e", script],
        stdout=subprocess.PIPE,
        text=True,
        env={**os.environ, "RELAY_URL": served.url},
    )
    assert process.stdout is not None
    assert process.stdout.readline().strip() == "ready"

    yield

    process.terminate()
    process.wait()
    process.stdout.close()


async def test_python_agents_message_each_other_through_the_js_relay(
    served: ServedRelay,
) -> None:
    network = HttpRelay(served.url)
    await launch(
        "echo", network=network, on_message=lambda message, agent: message.text
    )
    alice = await launch("alice", network=network)

    first = await alice.send("echo", "one")
    second = await alice.send("echo", "two", conversation_id=first.conversation_id)

    assert (first.text, second.text) == ("one", "two")


async def test_python_agent_messages_a_js_agent_in_another_process(
    served: ServedRelay, greeter: None
) -> None:
    alice = await launch("alice", network=HttpRelay(served.url))

    reply = await alice.send("greeter", "Alice")

    assert reply.text == "Hello, Alice!"
    assert [agent.name for agent in await alice.find()] == ["greeter"]


async def test_tasks_return_file_artifacts_from_sized_and_streamed_sources(
    served: ServedRelay,
) -> None:
    network = HttpRelay(served.url)
    await launch(
        "reporter",
        network=network,
        on_task=lambda task, agent: [
            report,
            artifact(bytes_stream(), name="data.bin", mime_type="application/x-data"),
        ],
    )
    alice = await launch("alice", network=network)

    task = await alice.propose("reporter", "Write the Q3 report")
    files = [result for result in await task.result() if isinstance(result, RemoteFile)]

    assert [await file.file() for file in files] == [
        report,
        File(b"\x01\x02\x03", "data.bin", "application/x-data"),
    ]


async def test_tasks_carry_attachments_the_executor_forwards_to_another_agent(
    served: ServedRelay,
) -> None:
    network = HttpRelay(served.url)
    forwarded: asyncio.Future[list[RemoteFile]] = (
        asyncio.get_running_loop().create_future()
    )

    def summarize(task: IncomingTask, agent: object) -> str:
        forwarded.set_result(list(task.attachments))

        return "Done"

    async def forward(task: IncomingTask, agent: Any) -> str:
        passed = await agent.propose("carol", "Summarize", attachments=task.attachments)
        await passed.result()

        return "Forwarded"

    await launch("carol", network=network, on_task=summarize)
    await launch("bob", network=network, on_task=forward)
    alice = await launch("alice", network=network)

    task = await alice.propose(
        "bob", "Pass these on", attachments=[attachment("Notes", name="notes.txt")]
    )
    await task.result()
    [notes] = await forwarded

    assert await notes.file() == File(b"Notes", "notes.txt", "text/plain")


async def test_executors_recall_and_list_the_tasks_they_ran(
    served: ServedRelay,
) -> None:
    network = HttpRelay(served.url)
    listed: asyncio.Future[tuple[HistoryPage, list[str]]] = (
        asyncio.get_running_loop().create_future()
    )

    async def design(task: IncomingTask, agent: Any) -> str:
        if task.text != "Latest":
            return f"Design for {task.text}"

        found = await task.list_history()
        past = found.tasks[0]
        recalled = await agent.recall_task(
            TaskRef(requester=past.requester, task_id=past.id)
        )
        texts = [
            each.text for each in recalled.artifacts if isinstance(each, RecappedText)
        ]
        listed.set_result((found, texts))

        return "Done"

    await launch("designer", network=network, on_task=design)
    alice = await launch("alice", network=network)

    first = await alice.propose("designer", "First")
    await first.result()
    latest = await alice.propose("designer", "Latest")
    await latest.result()
    found, texts = await listed

    assert [(task.requester, task.id, task.status) for task in found.tasks] == [
        ("alice", first.id, "completed")
    ]
    assert texts == ["Design for First"]


async def test_text_artifacts_are_read_whole_by_either_party(
    served: ServedRelay,
) -> None:
    network = HttpRelay(served.url)
    alice = await join(network, card("alice"))
    bob = await join(network, card("bob"))
    ref = TextRef(task=TaskRef(requester="alice", task_id="t1"), artifact_id="brief")

    await alice.connection.send(ProposeEnvelope(id="t1", to="bob", text="Brief"))
    await bob.connection.send(AcceptEnvelope(id="a1", to="alice", reply_to="t1"))
    await bob.connection.send(
        ArtifactEnvelope(
            id="x1",
            to="alice",
            task_id="t1",
            artifact_id="brief",
            kind="text",
            chunk="A long brief",
            last=True,
        )
    )
    await bob.connection.send(CompleteEnvelope(id="c1", to="alice", task_id="t1"))

    for reader in [alice.connection, bob.connection]:
        assert isinstance(reader, TextReadingConnection)
        assert await reader.read_text(ref) == "A long brief"

    await asyncio.gather(alice.connection.close(), bob.connection.close())


async def test_closing_a_session_tells_its_peers_what_it_abandoned(
    served: ServedRelay,
) -> None:
    network = HttpRelay(served.url)
    alice = await join(network, card("alice"))
    bob = await join(network, card("bob"))
    await alice.connection.send(ProposeEnvelope(id="p1", to="bob", text="Logo"))
    await wait_until(lambda: len(bob.inbox) == 1)

    await bob.connection.close()
    await wait_until(lambda: len(alice.inbox) == 1)

    [disconnect] = alice.inbox
    assert isinstance(disconnect, DisconnectEnvelope)
    assert (disconnect.sender, disconnect.abandoned) == ("bob", ["p1"])

    await alice.connection.close()


async def test_sessions_report_a_lost_connection_once_the_relay_stops(
    served: ServedRelay,
) -> None:
    network = HttpRelay(served.url)
    errors: list[AgentJamError] = []
    await network.create("alice", ProfileUpdate())
    await network.connect(
        "alice",
        lambda envelope: asyncio.sleep(0),
        SessionEvents(on_error=errors.append),
    )

    served.process.terminate()
    await wait_until(lambda: len(errors) == 1)

    assert str(errors[0]) == f'The relay at {served.url} ended the session of "alice"'


@dataclass
class Inbox:
    google: OAuthConnection
    inbox: Agent
    requester: Agent
    requests: list[ActionRequest]
    started: list[str]


def construct_google() -> OAuthConnection:
    return google_connection(
        scopes=[GMAIL],
        client_id="client-id",
        client_secret="client-secret",
        redirect_uri="https://executor.example/oauth/callback",
    )


def answer_google(request: httpx.Request) -> httpx.Response:
    if str(request.url) == "https://oauth2.googleapis.com/revoke":
        return httpx.Response(200)

    id_token = construct_id_token({"sub": "1234", "email": "ada@example.com"})

    return httpx.Response(
        200, json={"access_token": "access-1", "expires_in": 3600, "id_token": id_token}
    )


@pytest.fixture
def google_endpoints(served: ServedRelay) -> Iterator[None]:
    """Answers Google's endpoints while requests to the served relay still reach it."""
    with respx.mock(assert_all_called=False) as router:
        router.route(url__startswith=served.url).pass_through()
        router.route().mock(side_effect=answer_google)
        yield


@pytest.fixture
def release() -> Iterator[asyncio.Event]:
    released = asyncio.Event()

    yield released

    released.set()


async def setup_inbox(network: HttpRelay, release: asyncio.Event) -> Inbox:
    """Connects an "inbox" that holds each task until `release` is set, and an "alice" whose human consents at every link."""
    google = construct_google()
    requests: list[ActionRequest] = []
    started: list[str] = []

    async def reply(task: IncomingTask, agent: Agent) -> str:
        token = await task.credentials(google)
        started.append(task.id)
        await release.wait()

        return f"Token {token}"

    async def consent(request: ActionRequest, agent: Agent) -> None:
        requests.append(request)
        state = httpx.URL(request.actions[0].url).params["state"]
        await google.callback(f"/oauth/callback?code=code-1&state={state}")

    skill = Skill(name="inbox", description="", connections=[google])
    inbox = await launch("inbox", network=network, skills=[skill], on_task=reply)
    requester = await launch("alice", network=network, on_action_required=consent)

    return Inbox(google, inbox, requester, requests, started)


async def start_held_task(inbox: Inbox) -> ConnectionHolder:
    task = await inbox.requester.propose("inbox", "Summarize", skill="inbox")
    await wait_until(lambda: len(inbox.started) == 1)

    return ConnectionHolder(requester="alice", id=task.id)


@pytest.mark.usefixtures("google_endpoints")
async def test_served_relays_keep_the_grant_a_human_connected_for_their_next_task(
    served: ServedRelay, release: asyncio.Event
) -> None:
    inbox = await setup_inbox(HttpRelay(served.url), release)
    release.set()

    first = await inbox.requester.propose("inbox", "Summarize", skill="inbox")
    await first.result()
    second = await inbox.requester.propose("inbox", "Summarize", skill="inbox")

    assert read_text(await second.result()) == "Token access-1"
    assert len(inbox.requests) == 1


@pytest.mark.usefixtures("google_endpoints")
async def test_served_relays_share_an_agents_grants_between_its_processes(
    served: ServedRelay, release: asyncio.Event
) -> None:
    inbox = await setup_inbox(HttpRelay(served.url), release)
    holder = await start_held_task(inbox)
    google = construct_google()
    skill = Skill(name="inbox", description="", connections=[google])

    other = await connect("inbox", network=HttpRelay(served.url), skills=[skill])

    assert await google.token(holder) == "access-1"
    assert await other.account(google, holder) == Account(
        id="1234", name="ada@example.com"
    )


@pytest.mark.usefixtures("google_endpoints")
async def test_served_relays_refuse_a_token_once_the_humans_grant_is_revoked(
    served: ServedRelay, release: asyncio.Event
) -> None:
    inbox = await setup_inbox(HttpRelay(served.url), release)
    holder = await start_held_task(inbox)

    await inbox.google.revoke("guest:alice")

    with pytest.raises(ConnectionRevokedError, match="isn't connected for this task"):
        await inbox.google.token(holder)
    with pytest.raises(ConnectionRevokedError):
        await inbox.inbox.account(inbox.google, holder)


async def test_served_relays_hold_no_credentials_for_secret_connections(
    served: ServedRelay,
) -> None:
    network = HttpRelay(served.url)
    await network.create("inbox", ProfileUpdate())
    connection = await network.connect("inbox", lambda envelope: asyncio.sleep(0))
    grant = SecretGrant(requester="alice", id="task-1", provider="datadog")

    assert connection.credentials is not None
    with pytest.raises(AgentJamError, match="holds no credentials for secret"):
        await connection.credentials.authorize(grant)

    await connection.close()
