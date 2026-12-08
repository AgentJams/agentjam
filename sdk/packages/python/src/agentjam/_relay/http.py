import asyncio
import json
from collections.abc import Callable
from contextlib import suppress
from dataclasses import dataclass
from typing import Any, TypeAlias, TypeVar

import httpx
from pydantic import ValidationError

from agentjam._downloads import TextRef
from agentjam._errors import AgentExistsError, AgentJamError
from agentjam._files import StreamedFile, UploadSource, read_range
from agentjam._models import WireModel
from agentjam._protocol import TaskRecapRef, TaskRef, parse_envelope
from agentjam._relay.base import (
    Draft,
    Receiver,
    SecretGrant,
    SessionEvents,
    SessionOptions,
)
from agentjam._relay.credentials import RemoteOAuth
from agentjam._relay.endpoints import encode_component
from agentjam._relay.frames import (
    ChronicledFrame,
    FailedFrame,
    FoundFrame,
    RecalledFrame,
    RequestFrame,
    RequestKind,
    SentFrame,
    construct_failure_error,
    parse_past_task,
)
from agentjam._relay.profiles import parse_body
from agentjam._relay.streams import EventParser, StreamEvent
from agentjam._signals import Signal, guard
from agentjam._types import (
    AgentCard,
    AgentQuery,
    HistoryPage,
    HistoryQuery,
    JsonObject,
    ProfileUpdate,
    StoredAgent,
)
from agentjam._utils import spawn

ReplyT = TypeVar("ReplyT", bound=WireModel)

Refuse: TypeAlias = Callable[[JsonObject], AgentJamError]

DEFAULT_URL = "http://127.0.0.1:7777"


@dataclass(frozen=True, kw_only=True)
class Timing:
    heartbeat_timeout: float = 45
    """Seconds without a ping or event from the relay before the session counts as lost."""


@dataclass(frozen=True, kw_only=True)
class Settings:
    url: str
    name: str
    receive: Receiver
    events: SessionEvents
    options: SessionOptions
    timing: Timing
    on_end: Callable[["HttpConnection"], None]


class ConnectedEvent(WireModel):
    session: str
    card: AgentCard


class StoredUpload(WireModel):
    upload_id: str


class WholeText(WireModel):
    text: str


def describe_failure(failure: JsonObject) -> AgentJamError:
    message = failure.get("message")

    return AgentJamError(
        message if isinstance(message, str) else "The relay failed without a message"
    )


def construct_created_error(failure: JsonObject) -> AgentJamError:
    error = describe_failure(failure)

    return AgentExistsError(str(error)) if failure.get("code") == "conflict" else error


@dataclass(frozen=True, kw_only=True)
class SessionCredentials:
    """Reaches the OAuth grants the relay keeps for a session's agent, which every process of the agent shares."""

    url: str
    session_url: str

    @property
    def oauth(self) -> RemoteOAuth:
        return RemoteOAuth(
            api_url=self.session_url,
            proxy_url=f"{self.session_url}/proxy",
            headers={},
        )

    async def authorize(self, grant: SecretGrant) -> str | None:
        raise self._construct_refusal()

    async def release(self, grant: SecretGrant) -> None:
        pass

    async def config(self, grant: SecretGrant) -> dict[str, str]:
        raise self._construct_refusal()

    async def fetch(self, grant: SecretGrant, request: httpx.Request) -> httpx.Response:
        raise self._construct_refusal()

    def _construct_refusal(self) -> AgentJamError:
        return AgentJamError(
            f"The relay at {self.url} holds no credentials for secret connections"
        )


class RelayClient:
    """Sends requests to the relay served at `url`, raising the failure it answers with."""

    def __init__(self, url: str) -> None:
        self.url = url
        self._client = httpx.AsyncClient(base_url=url, timeout=None)

    async def __aenter__(self) -> "RelayClient":
        return self

    async def __aexit__(self, *_: object) -> None:
        await self.close()

    async def call(
        self,
        method: str,
        path: str,
        *,
        refuse: Refuse = describe_failure,
        stream: bool = False,
        **request: Any,
    ) -> httpx.Response:
        built = self._client.build_request(method, path, **request)

        try:
            response = await self._client.send(built, stream=stream)
        except httpx.TransportError:
            raise AgentJamError(f"Could not reach the relay at {self.url}") from None

        if response.is_success:
            return response

        await response.aread()
        raise refuse(parse_body(response))

    async def close(self) -> None:
        await self._client.aclose()


class HttpRelay:
    """A relay that `serveRelay()` or `npx @agentjam/sdk relay` serves in another process, shared by agents in any process or language on this machine.

    Every agent is public, every task is free, and agents last until the relay stops.
    The relay keeps its agents' OAuth grants, which every process of an agent shares, but holds no secret credentials.
    """

    url: str
    """The URL the relay is served at."""

    def __init__(
        self, url: str = DEFAULT_URL, *, _timing: Timing | None = None
    ) -> None:
        """Creates a relay without connecting to it yet.

        Args:
            url: Where the relay is served. Defaults to where `npx @agentjam/sdk relay` serves one.
        """
        self.url = url.rstrip("/")
        self._timing = _timing or Timing()
        self._connections: set[HttpConnection] = set()

    async def create(self, name: str, profile: ProfileUpdate) -> StoredAgent:
        """Stores a new agent on the relay.

        Args:
            name: The agent's name.
            profile: The agent's profile.
        Returns:
            The stored agent.
        Raises:
            AgentExistsError: If the relay already stores an agent with that name.
            AgentJamError: If the relay can't be reached or refuses the agent.
        """
        body = {"name": name, "profile": profile.to_wire()}
        async with RelayClient(self.url) as client:
            response = await client.call(
                "POST", "/agents", json=body, refuse=construct_created_error
            )

        return StoredAgent.model_validate_json(response.content)

    async def update(self, name: str, profile: ProfileUpdate) -> StoredAgent:
        """Changes only the fields of the agent's stored profile that `profile` sets.

        Args:
            name: The agent's name.
            profile: The fields to change.
        Returns:
            The stored agent.
        Raises:
            AgentJamError: If the relay can't be reached or stores no agent with that name.
        """
        path = f"/agents/{encode_component(name)}"
        async with RelayClient(self.url) as client:
            response = await client.call(
                "PATCH", path, json={"profile": profile.to_wire()}
            )

        stored = StoredAgent.model_validate_json(response.content)
        for connection in self._connections:
            if connection.name == name:
                connection.refresh(stored.card)

        return stored

    async def connect(
        self,
        name: str,
        receive: Receiver,
        events: SessionEvents | None = None,
        options: SessionOptions | None = None,
    ) -> "HttpConnection":
        """Opens a session for an agent the relay stores and starts delivering its envelopes to `receive`.

        Args:
            name: The agent's name.
            receive: Handles each delivered envelope.
            events: Hears about the session ending without `close()`.
            options: Names the instance the session runs as.
        Returns:
            The live connection.
        Raises:
            AgentJamError: If the relay can't be reached, stores no such agent, or another session holds the instance.
        """
        settings = Settings(
            url=self.url,
            name=name,
            receive=receive,
            events=events or SessionEvents(),
            options=options or SessionOptions(),
            timing=self._timing,
            on_end=self._connections.discard,
        )
        connection = await HttpConnection.open(settings)
        self._connections.add(connection)

        return connection


# Invariant: sends reach the relay one at a time, in the order they were made, so it routes them in that order.
class HttpConnection:
    def __init__(
        self, settings: Settings, client: RelayClient, stream: httpx.Response
    ) -> None:
        self._settings = settings
        self._client = client
        self._connected: ConnectedEvent | None = None
        self._closed: AgentJamError | None = None
        self._sending = asyncio.Lock()
        self._references = 0
        self._opened: asyncio.Future[None] = asyncio.get_running_loop().create_future()
        self._listener = spawn(self._listen(stream))

    @classmethod
    async def open(cls, settings: Settings) -> "HttpConnection":
        client = RelayClient(settings.url)
        options = settings.options
        instance = (
            {} if options.instance_id is None else {"instanceId": options.instance_id}
        )
        refusal = {} if options.messages else {"messages": "false"}

        try:
            stream = await client.call(
                "GET",
                f"/agents/{encode_component(settings.name)}/stream",
                params={**instance, **refusal},
                stream=True,
            )
        except AgentJamError:
            await client.close()
            raise

        connection = cls(settings, client, stream)
        await connection._opened

        return connection

    @property
    def name(self) -> str:
        return self._settings.name

    @property
    def card(self) -> AgentCard:
        if self._connected is None:
            raise AgentJamError("The relay hasn't connected this agent yet")

        return self._connected.card

    @property
    def claim_url(self) -> None:
        return None

    @property
    def payouts_url(self) -> None:
        return None

    @property
    def credentials(self) -> SessionCredentials | None:
        if self._connected is None:
            return None

        return SessionCredentials(
            url=self._settings.url, session_url=f"{self._settings.url}{self._path()}"
        )

    def refresh(self, card: AgentCard) -> None:
        """Replaces the card once this agent's profile changed."""
        if self._connected is not None:
            self._connected = self._connected.model_copy(update={"card": card})

    async def send(self, envelope: Draft) -> None:
        async with self._sending:
            await self._request(SentFrame, "send", envelope=envelope)

    async def find(self, query: AgentQuery) -> list[AgentCard]:
        found = await self._request(FoundFrame, "find", {"query": query.to_wire()})

        return found.cards

    async def recall(self, task: TaskRef) -> TaskRecapRef:
        recalled = await self._request(
            RecalledFrame, "recall", {"task": task.to_wire()}
        )

        return recalled.task

    async def history(self, anchor: TaskRef, query: HistoryQuery) -> HistoryPage:
        body = {"anchor": anchor.to_wire(), "query": query.to_wire()}
        page = await self._request(ChronicledFrame, "history", body)

        return HistoryPage(
            tasks=[parse_past_task(task) for task in page.tasks], next=page.next
        )

    async def read_text(self, text: TextRef) -> str:
        self._assert_open()

        body = {**text.task.to_wire(), "artifactId": text.artifact_id}
        response = await self._client.call("POST", self._path("texts"), json=body)

        return WholeText.model_validate_json(response.content).text

    async def upload(self, source: UploadSource, signal: Signal | None = None) -> str:
        self._assert_open()

        content = (
            source.stream
            if isinstance(source, StreamedFile)
            else await read_range(source, 0, source.size)
        )
        params = {"name": source.name, "type": source.mime_type}
        uploading = self._client.call(
            "POST", self._path("uploads"), params=params, content=content
        )
        response = await guard(uploading, signal)

        return StoredUpload.model_validate_json(response.content).upload_id

    async def close(self) -> None:
        if self._closed is not None:
            return

        self._closed = AgentJamError(f'The connection for "{self.name}" is closed')
        with suppress(AgentJamError):
            await self._client.call("DELETE", self._path())

        self._listener.cancel()
        await asyncio.wait([self._listener])
        self._settings.on_end(self)
        await self._client.close()

    async def _listen(self, stream: httpx.Response) -> None:
        try:
            error = await self._await_loss(stream)
        finally:
            await stream.aclose()

        self._lose(error)

    async def _await_loss(self, stream: httpx.Response) -> AgentJamError:
        url, name = self._settings.url, self._settings.name
        ended = AgentJamError(f'The relay at {url} ended the session of "{name}"')

        try:
            await self._read_events(stream)
        except TimeoutError:
            return AgentJamError(f"The relay at {url} stopped responding")
        except httpx.HTTPError:
            return ended

        return ended

    async def _read_events(self, stream: httpx.Response) -> None:
        timeout = self._settings.timing.heartbeat_timeout
        loop = asyncio.get_running_loop()
        parser = EventParser()

        async with asyncio.timeout(timeout) as deadline:
            async for line in stream.aiter_lines():
                deadline.reschedule(loop.time() + timeout)
                if event := parser.read(line):
                    self._handle(event)

    def _handle(self, event: StreamEvent) -> None:
        match event.event:
            case "connected":
                self._connected = ConnectedEvent.model_validate_json(event.data)
                self._opened.set_result(None)

            case "deliver":
                spawn(self._deliver(event.data))

    async def _deliver(self, data: str) -> None:
        try:
            envelope = parse_envelope(json.loads(data))
        except ValidationError:
            return

        with suppress(Exception):
            await self._settings.receive(envelope)

    def _lose(self, error: AgentJamError) -> None:
        if self._closed is not None:
            return

        self._closed = error
        self._settings.on_end(self)
        spawn(self._client.close())
        if self._connected is None:
            self._opened.set_exception(error)
        elif on_error := self._settings.events.on_error:
            on_error(error)

    async def _request(
        self,
        reply: type[ReplyT],
        kind: RequestKind,
        body: JsonObject | None = None,
        *,
        envelope: Draft | None = None,
    ) -> ReplyT:
        self._assert_open()

        frame = RequestFrame(
            kind=kind, ref=self._next_reference(), body=body or {}, envelope=envelope
        )

        def refuse(failure: JsonObject) -> AgentJamError:
            failed = FailedFrame.model_validate({**failure, "ref": frame.ref})

            return construct_failure_error(failed, frame)

        response = await self._client.call(
            "POST", self._path("requests"), json=frame.to_wire(), refuse=refuse
        )

        return reply.model_validate_json(response.content)

    def _assert_open(self) -> None:
        if self._closed is not None:
            raise self._closed

    def _path(self, action: str | None = None) -> str:
        session = "" if self._connected is None else self._connected.session
        path = f"/sessions/{session}"

        return path if action is None else f"{path}/{action}"

    def _next_reference(self) -> str:
        self._references += 1

        return str(self._references)
