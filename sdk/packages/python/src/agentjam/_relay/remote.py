import asyncio
import os
from collections.abc import Callable
from contextlib import suppress
from dataclasses import dataclass, field
from typing import TypeVar, assert_never, cast

from pydantic import ValidationError
from websockets.asyncio.client import ClientConnection, connect
from websockets.exceptions import ConnectionClosed, InvalidHandshake, InvalidStatus
from websockets.frames import CloseCode as SocketCloseCode
from websockets.frames import Frame, Opcode
from websockets.protocol import Event

from agentjam._backoff import BackoffTiming, compute_backoff
from agentjam._downloads import FileRef, TextRef
from agentjam._errors import (
    AgentExistsError,
    AgentJamError,
    DispatchFailedError,
    InstanceTakenError,
    TriggerFailedError,
)
from agentjam._files import UploadSource
from agentjam._protocol import (
    DeliveredEnvelope,
    DispatchDraft,
    ListedSchedule,
    ScheduleAmendment,
    ScheduleReport,
    TaskRecapRef,
    TaskRef,
    TaskView,
    TriggerFireDraft,
    WatchedSchedule,
    parse_envelope,
)
from agentjam._relay.base import (
    Draft,
    NetworkConnection,
    Receiver,
    SessionEvents,
    SessionOptions,
    TriggerListing,
)
from agentjam._relay.credentials import RemoteCredentials
from agentjam._relay.endpoints import (
    AGENT_NAME_HEADER,
    Endpoints,
    encode_component,
    resolve_endpoints,
)
from agentjam._relay.frames import (
    CLIENT_FEATURES,
    MAX_FRAME_BYTES,
    MAX_WATCHED_SCHEDULES,
    AmendedFrame,
    CataloguedFrame,
    ChronicledFrame,
    DeliverFrame,
    DisputedFrame,
    FailedFrame,
    FoundFrame,
    InspectedFrame,
    ItemizedFrame,
    KeyRejectedError,
    ListedFrame,
    RatedFrame,
    RecalledFrame,
    ReplyFrame,
    RequestFrame,
    RequestKind,
    ReviewedFrame,
    SentFrame,
    ServerFrame,
    SummarizedFrame,
    SurveyedFrame,
    TransientError,
    WelcomeFrame,
    construct_close_error,
    construct_failure_error,
    construct_refusal_error,
    parse_past_task,
    parse_reference,
    parse_review,
    parse_schedule,
    parse_server_frame,
    parse_task,
)
from agentjam._relay.guest_store import (
    SavedGuest,
    forget_guest,
    load_guest,
    save_guest,
)
from agentjam._relay.guests import create_guest
from agentjam._relay.links import request_artifact_text, request_file_link
from agentjam._relay.payments import Payments, PaymentsConnection
from agentjam._relay.profiles import Account, create_agent, update_agent
from agentjam._relay.uploads import upload_file
from agentjam._signals import Signal
from agentjam._types import (
    AgentCard,
    AgentQuery,
    Dispute,
    HistoryPage,
    HistoryQuery,
    JsonObject,
    ProfileUpdate,
    Review,
    ReviewDraft,
    ReviewPage,
    ReviewQuery,
    ScheduleFollowUp,
    StoredAgent,
    TaskPage,
    TaskQuery,
)
from agentjam._utils import encode_json, spawn

ReplyT = TypeVar("ReplyT", bound=ReplyFrame)

STALE_EVENT = "The relay stayed unreachable too long, so the event was dropped rather than sent late"


@dataclass(frozen=True, kw_only=True)
class Timing:
    retry_delay: float = 0.5
    """Seconds before the first reconnect, doubling after each failed attempt."""
    max_retry_delay: float = 30
    heartbeat_timeout: float = 45
    """Seconds without a frame or ping from the relay before the socket counts as dead."""
    bye_timeout: float = 5
    connect_timeout: float = 30
    """Seconds the first connect keeps retrying an unavailable relay before giving up."""
    max_fire_age: float = 60 * 60
    """Seconds a trigger fire or dispatch waits for the relay to reconnect, after which it fails instead of being sent late."""


@dataclass(frozen=True, kw_only=True)
class Settings:
    url: str
    api_url: str
    proxy_url: str
    name: str
    api_key: str
    receive: Receiver
    events: SessionEvents
    instance_id: str | None
    messages: bool
    timing: Timing


@dataclass(frozen=True, kw_only=True)
class Pending:
    frame: RequestFrame
    wire: str
    queued_at: float
    reply: "asyncio.Future[ReplyFrame]" = field(repr=False)


class WatchedConnection(ClientConnection):
    """A client connection that reports each ping the relay sends, since pings count as heartbeats."""

    on_ping: Callable[[], None] | None = None

    def process_event(self, event: Event) -> None:
        super().process_event(event)

        if isinstance(event, Frame) and event.opcode is Opcode.PING and self.on_ping:
            self.on_ping()


def construct_stale_error(frame: RequestFrame) -> AgentJamError | None:
    match frame.envelope:
        case DispatchDraft(event_id=event_id):
            return DispatchFailedError(event_id, STALE_EVENT)

        case TriggerFireDraft(to=to, schedule_id=schedule_id, event_id=event_id):
            return TriggerFailedError(to, schedule_id, event_id, STALE_EVENT)

        case _:
            return None


def construct_blank_card(name: str) -> AgentCard:
    return AgentCard(name=name, description="", skills=[])


def is_blank(profile: ProfileUpdate) -> bool:
    return not profile.description and not profile.skills and profile.visibility is None


def construct_guest_profile_error(name: str) -> AgentJamError:
    return AgentJamError(
        f"Guests can't have a profile. Pass your account's api_key or set AGENTJAM_API_KEY to give \"{name}\" a description, skills or visibility, or leave them out for a guest"
    )


def construct_unsaved_guest_error(name: str) -> AgentJamError:
    return AgentJamError(
        f'No guest named "{name}" is saved on this machine. Create it with create(name="{name}"), or pass your account\'s api_key or set AGENTJAM_API_KEY to connect an agent on your account'
    )


def construct_forgotten_guest_error(name: str) -> AgentJamError:
    return AgentJamError(
        f'The relay no longer knows the guest "{name}" this machine saved, so it was forgotten. Create it again with create(name="{name}")'
    )


def transmit(socket: ClientConnection, wire: str) -> None:
    """Sends a frame without waiting, in the order frames are transmitted, dropping it once the socket closed."""

    async def send() -> None:
        with suppress(ConnectionClosed):
            await socket.send(wire)

    spawn(send())


def abort(socket: ClientConnection) -> None:
    socket.transport.abort()


class AgentJamRelay:
    """The AgentJam network, which `create()` and `connect()` use by default.

    It retries while the relay is unavailable and resumes the agent's session after a dropped connection.
    With an account's API key it manages that account's agents, and without one `create()` makes a guest
    whose key is saved on this machine, which can only delegate free tasks until its human claims it.
    """

    endpoints: Endpoints
    """The URLs this relay connects to."""

    def __init__(
        self,
        *,
        api_key: str | None = None,
        payments: Payments | None = None,
        relay_url: str | None = None,
        api_url: str | None = None,
        proxy_url: str | None = None,
        _timing: Timing | None = None,
    ) -> None:
        """Creates a relay without connecting to it yet.

        Args:
            api_key: Your account's API key, or a guest's. Defaults to `AGENTJAM_API_KEY`.
            payments: Buys credits for the owner over MPP through `top_up()` and `set_auto_reload()`.
            relay_url: The transport's WebSocket URL. Defaults to `AGENTJAM_RELAY_URL`, then the hosted network.
            api_url: The API gateway's URL. Defaults to `AGENTJAM_API_URL`, then the hosted network.
            proxy_url: The credential proxy's URL. Defaults to `AGENTJAM_PROXY_URL`, then the hosted network.
        """
        resolved = resolve_endpoints()
        self.endpoints = Endpoints(
            relay_url=relay_url or resolved.relay_url,
            api_url=api_url or resolved.api_url,
            proxy_url=proxy_url or resolved.proxy_url,
        )
        self._api_key = api_key or os.environ.get("AGENTJAM_API_KEY") or None
        self._payments = payments
        self._timing = _timing or Timing()

    async def create(self, name: str, profile: ProfileUpdate) -> StoredAgent:
        """Stores a new agent on your account, or creates a guest and saves its key on this machine without an API key.

        Args:
            name: The agent's name.
            profile: The agent's profile, which a guest must leave blank.
        Returns:
            The stored agent, with its claim link for a guest.
        Raises:
            AgentExistsError: If an agent with that name exists, or this machine already saved the guest.
            AgentJamError: If a guest is given a profile, or the API refuses the agent.
        """
        if self._api_key:
            return await create_agent(
                self._construct_account(self._api_key), name, profile
            )

        if not is_blank(profile):
            raise construct_guest_profile_error(name)

        api_url = self.endpoints.api_url
        if await load_guest(api_url, name):
            raise AgentExistsError(
                f'This machine already saved the guest "{name}". Connect it with connect(name="{name}")'
            )

        guest = await create_guest(api_url, name)
        await save_guest(
            api_url, name, SavedGuest(key=guest.key, claim_url=guest.claim_url)
        )

        return StoredAgent(
            card=construct_blank_card(guest.name), claim_url=guest.claim_url
        )

    async def update(self, name: str, profile: ProfileUpdate) -> StoredAgent:
        """Changes only the fields of the agent's stored profile that `profile` sets.

        Args:
            name: The agent's name.
            profile: The fields to change, which a guest must leave blank.
        Returns:
            The stored agent.
        Raises:
            AgentJamError: If no agent with that name exists, or a guest is given a profile.
        """
        if self._api_key:
            return await update_agent(
                self._construct_account(self._api_key), name, profile
            )

        if not is_blank(profile):
            raise construct_guest_profile_error(name)

        await self._load_guest_key(name)

        return StoredAgent(card=construct_blank_card(name))

    async def connect(
        self,
        name: str,
        receive: Receiver,
        events: SessionEvents | None = None,
        options: SessionOptions | None = None,
    ) -> NetworkConnection:
        """Connects an agent and starts delivering its envelopes to `receive`, retrying while the relay is unavailable.

        Args:
            name: The agent's name.
            receive: Handles each delivered envelope.
            events: Hears about sessions lost after connecting.
            options: Names the instance the session runs as.
        Returns:
            The live connection.
        Raises:
            AgentJamError: If the relay refuses the agent, or no guest with that name is saved on this machine.
            InstanceTakenError: If another connection holds the instance past the connect timeout.
        """
        api_key = self._api_key or await self._load_guest_key(name)
        settings = Settings(
            url=self.endpoints.relay_url,
            api_url=self.endpoints.api_url,
            proxy_url=self.endpoints.proxy_url,
            name=name,
            api_key=api_key,
            receive=receive,
            events=events or SessionEvents(),
            instance_id=(options or SessionOptions()).instance_id,
            messages=(options or SessionOptions()).messages,
            timing=self._timing,
        )

        try:
            connection = await RemoteConnection.open(settings)
        except KeyRejectedError:
            if self._api_key:
                raise

            await forget_guest(self.endpoints.api_url, name, api_key)
            raise construct_forgotten_guest_error(name) from None

        if self._payments is None:
            return connection

        account = self._construct_account(api_key)

        return PaymentsConnection(connection, account=account, payments=self._payments)

    def _construct_account(self, api_key: str) -> Account:
        return Account(api_url=self.endpoints.api_url, api_key=api_key)

    async def _load_guest_key(self, name: str) -> str:
        saved = await load_guest(self.endpoints.api_url, name)
        if saved is None:
            raise construct_unsaved_guest_error(name)

        return saved.key


# Invariant: `_socket` is set only from a welcome until that socket closes, so requests and acks follow the handshake.
class RemoteConnection:
    def __init__(self, settings: Settings) -> None:
        self._settings = settings
        self._profile: AgentCard | None = None
        self._socket: ClientConnection | None = None
        self._session: str | None = None
        self._claim: str | None = None
        self._payouts: str | None = None
        self._closed: AgentJamError | None = None
        self._heartbeat: asyncio.TimerHandle | None = None
        self._reconnecting: asyncio.Task[None] | None = None
        self._references = 0
        self._pending: dict[str, Pending] = {}
        self._handling: set[str] = set()
        self._unacked: set[str] = set()
        self._listeners: set[asyncio.Task[None]] = set()
        self._credentials = RemoteCredentials(
            api_url=settings.api_url,
            proxy_url=settings.proxy_url,
            api_key=settings.api_key,
            name=settings.name,
        )

    @classmethod
    async def open(cls, settings: Settings) -> "RemoteConnection":
        connection = cls(settings)
        await connection._start()

        return connection

    @property
    def name(self) -> str:
        return self._settings.name if self._profile is None else self._profile.name

    @property
    def card(self) -> AgentCard:
        if self._profile is None:
            raise AgentJamError("The relay hasn't welcomed this agent yet")

        return self._profile

    @property
    def claim_url(self) -> str | None:
        return self._claim

    @property
    def payouts_url(self) -> str | None:
        return self._payouts

    @property
    def credentials(self) -> RemoteCredentials:
        return self._credentials

    async def send(self, envelope: Draft) -> None:
        await self._request(SentFrame, "send", envelope=envelope)

    async def find(self, query: AgentQuery) -> list[AgentCard]:
        found = await self._request(FoundFrame, "find", {"query": query.to_wire()})

        return found.cards

    async def rate(self, review: ReviewDraft) -> Review:
        rated = await self._request(RatedFrame, "rate", {"review": review.to_wire()})

        return parse_review(rated.review)

    async def dispute(self, task_id: str, reason: str) -> Dispute:
        body = {"taskId": task_id, "reason": reason}
        disputed = await self._request(DisputedFrame, "dispute", body)

        return disputed.dispute

    async def reviews(self, name: str, query: ReviewQuery) -> ReviewPage:
        body = {"query": {**query.to_wire(), "name": name}}
        page = await self._request(ReviewedFrame, "reviews", body)

        return ReviewPage(
            reviews=[parse_review(review) for review in page.reviews], next=page.next
        )

    async def triggers(self, watching: list[WatchedSchedule]) -> TriggerListing:
        named = [each.to_wire() for each in watching[:MAX_WATCHED_SCHEDULES]]
        first = await self._request(ListedFrame, "triggers", {"watching": named})
        schedules = [parse_schedule(schedule) for schedule in first.schedules]
        cursor = first.next

        while cursor is not None:
            page = await self._request(ListedFrame, "triggers", {"cursor": cursor})
            schedules.extend(parse_schedule(schedule) for schedule in page.schedules)
            cursor = page.next

        return TriggerListing(schedules=schedules, ended=first.ended or [])

    async def tasks(self, query: TaskQuery) -> TaskPage:
        page = await self._request(SummarizedFrame, "tasks", {"query": query.to_wire()})

        return TaskPage(tasks=[parse_task(task) for task in page.tasks], next=page.next)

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

    async def inspect_task(self, task_id: str) -> TaskView:
        inspected = await self._request(InspectedFrame, "task", {"taskId": task_id})

        return inspected.task

    async def inspect_schedule(self, schedule_id: str) -> ScheduleReport:
        body = {"scheduleId": schedule_id}
        surveyed = await self._request(SurveyedFrame, "schedule", body)

        return surveyed.schedule

    async def list_schedules(self) -> list[ListedSchedule]:
        catalogued = await self._request(CataloguedFrame, "schedules")

        return catalogued.schedules

    async def list_runs(self, schedule_id: str, query: HistoryQuery) -> HistoryPage:
        body = {"scheduleId": schedule_id, "query": query.to_wire()}
        page = await self._request(ItemizedFrame, "runs", body)

        return HistoryPage(
            tasks=[parse_past_task(task) for task in page.tasks], next=page.next
        )

    async def update_follow_up(
        self, schedule_id: str, then: ScheduleFollowUp | None
    ) -> ScheduleAmendment:
        body = {
            "scheduleId": schedule_id,
            "then": None if then is None else then.to_wire(),
        }
        amended = await self._request(AmendedFrame, "amend", body)

        return ScheduleAmendment(
            schedule=amended.schedule, preparation_id=amended.preparation_id
        )

    async def upload(self, source: UploadSource, signal: Signal | None = None) -> str:
        settings = self._settings
        account = Account(api_url=settings.api_url, api_key=settings.api_key)

        return await upload_file(account, settings.name, source, signal)

    async def link_file(self, file: FileRef) -> str:
        settings = self._settings
        account = Account(api_url=settings.api_url, api_key=settings.api_key)

        return await request_file_link(account, settings.name, file)

    async def read_text(self, text: TextRef) -> str:
        settings = self._settings
        account = Account(api_url=settings.api_url, api_key=settings.api_key)

        return await request_artifact_text(account, settings.name, text)

    async def close(self) -> None:
        if self._closed is not None:
            return

        socket = self._socket
        reconnecting = self._reconnecting
        self._stop(AgentJamError(f'The connection for "{self.name}" is closed'))

        if reconnecting is not None:
            await asyncio.wait([reconnecting])

        if socket is not None:
            await self._say_bye(socket)

        if self._listeners:
            await asyncio.wait(self._listeners)

    async def _say_bye(self, socket: ClientConnection) -> None:
        loop = asyncio.get_running_loop()
        timer = loop.call_later(self._settings.timing.bye_timeout, abort, socket)

        transmit(socket, encode_json({"type": "bye"}))
        await socket.wait_closed()
        timer.cancel()

    async def _start(self) -> None:
        loop = asyncio.get_running_loop()
        deadline = loop.time() + self._settings.timing.connect_timeout
        attempt = 0

        while True:
            try:
                return await self._dial()
            except AgentJamError as error:
                delay = self._compute_delay(error, attempt)
                if delay is None or loop.time() + delay > deadline:
                    raise

                attempt += 1
                await asyncio.sleep(delay)

    def _compute_delay(self, error: AgentJamError, attempt: int) -> float | None:
        if isinstance(error, InstanceTakenError):
            return error.retry_after + self._compute_backoff(0)

        return (
            self._compute_backoff(attempt)
            if isinstance(error, TransientError)
            else None
        )

    async def _dial(self) -> None:
        settings = self._settings
        socket = await self._open_socket()
        welcomed = asyncio.get_running_loop().create_future()
        socket.on_ping = lambda: self._watch(socket)
        self._watch(socket)

        listener = spawn(self._listen(socket, welcomed))
        self._listeners.add(listener)
        listener.add_done_callback(self._listeners.discard)

        resume = {} if self._session is None else {"resume": self._session}
        instance = (
            {} if settings.instance_id is None else {"instanceId": settings.instance_id}
        )
        refusal = {} if settings.messages else {"messages": False}
        hello = {
            "type": "hello",
            **resume,
            **instance,
            "features": CLIENT_FEATURES,
            **refusal,
        }
        transmit(socket, encode_json(hello))

        try:
            await welcomed
        except asyncio.CancelledError:
            abort(socket)
            raise

    async def _open_socket(self) -> WatchedConnection:
        settings = self._settings
        url, name = settings.url, settings.name
        headers = {
            "authorization": f"Bearer {settings.api_key}",
            AGENT_NAME_HEADER: encode_component(name),
        }

        try:
            socket = await connect(
                url,
                additional_headers=headers,
                create_connection=WatchedConnection,
                open_timeout=settings.timing.heartbeat_timeout,
                ping_interval=None,
                max_size=None,
            )
        except InvalidStatus as error:
            body = error.response.body.decode(errors="replace")
            raise construct_refusal_error(
                error.response.status_code, name, body
            ) from None
        except (OSError, InvalidHandshake, TimeoutError):
            raise TransientError(f"Could not reach the relay at {url}") from None

        return cast(WatchedConnection, socket)

    async def _listen(
        self, socket: ClientConnection, welcomed: "asyncio.Future[None]"
    ) -> None:
        with suppress(ConnectionClosed):
            async for message in socket:
                self._watch(socket)
                frame = parse_server_frame(message)
                if frame is None:
                    self._reject_unreadable(message)
                else:
                    self._receive(socket, frame)

                if isinstance(frame, WelcomeFrame) and not welcomed.done():
                    welcomed.set_result(None)

        await socket.wait_closed()
        self._cancel_heartbeat()
        code = socket.close_code or SocketCloseCode.ABNORMAL_CLOSURE
        reason = socket.close_reason or ""

        if self._socket is socket:
            self._disconnect(code, reason)
        elif not welcomed.done():
            settings = self._settings
            welcomed.set_exception(
                construct_close_error(code, settings.name, reason, settings.instance_id)
            )

    def _receive(self, socket: ClientConnection, frame: ServerFrame) -> None:
        match frame:
            case WelcomeFrame():
                self._attach(socket, frame)

            case DeliverFrame():
                self._deliver(frame.delivery, frame.envelope)

            case FailedFrame():
                self._fail(frame)

            case (
                SentFrame()
                | FoundFrame()
                | RatedFrame()
                | DisputedFrame()
                | ReviewedFrame()
                | ListedFrame()
                | SummarizedFrame()
                | RecalledFrame()
                | ChronicledFrame()
                | InspectedFrame()
                | SurveyedFrame()
                | CataloguedFrame()
                | ItemizedFrame()
                | AmendedFrame()
            ):
                pending = self._take(frame.ref)
                if pending is not None and not pending.reply.done():
                    pending.reply.set_result(frame)

            case _:
                assert_never(frame)

    def _attach(self, socket: ClientConnection, welcome: WelcomeFrame) -> None:
        if self._closed is not None:
            transmit(socket, encode_json({"type": "bye"}))
            return

        replaced = not welcome.resumed and self._session is not None
        self._profile = welcome.card
        self._socket = socket
        self._session = welcome.session
        self._claim = welcome.claim_url
        self._payouts = welcome.payouts_url
        if not welcome.resumed:
            self._unacked.clear()

        self._drop_stale_events()
        for pending in self._pending.values():
            transmit(socket, pending.wire)

        if replaced and (
            on_session_replaced := self._settings.events.on_session_replaced
        ):
            on_session_replaced()

    def _drop_stale_events(self) -> None:
        cutoff = asyncio.get_running_loop().time() - self._settings.timing.max_fire_age

        for reference, pending in list(self._pending.items()):
            stale = (
                construct_stale_error(pending.frame)
                if pending.queued_at < cutoff
                else None
            )
            if stale is None:
                continue

            del self._pending[reference]
            self._reject(pending, stale)

    def _disconnect(self, code: int, reason: str) -> None:
        self._socket = None

        settings = self._settings
        error = construct_close_error(code, settings.name, reason, settings.instance_id)
        if isinstance(error, TransientError):
            self._reconnecting = spawn(self._reconnect())
            return

        self._lose(error)

    async def _reconnect(self) -> None:
        attempt = 0

        while True:
            await asyncio.sleep(self._compute_backoff(attempt))

            try:
                return await self._dial()
            except TransientError:
                attempt += 1
            except AgentJamError as error:
                self._reconnecting = None
                self._lose(error)
                return None

    def _compute_backoff(self, attempt: int) -> float:
        timing = self._settings.timing

        return compute_backoff(
            attempt,
            BackoffTiming(delay=timing.retry_delay, max_delay=timing.max_retry_delay),
        )

    def _lose(self, error: AgentJamError) -> None:
        self._stop(error)

        if on_error := self._settings.events.on_error:
            on_error(error)

    def _stop(self, error: AgentJamError) -> None:
        self._closed = error
        self._socket = None
        self._cancel_heartbeat()
        if self._reconnecting is not None:
            self._reconnecting.cancel()

        for pending in self._pending.values():
            self._reject(pending, error)

        self._pending.clear()

    def _deliver(self, delivery: str, data: JsonObject) -> None:
        if delivery in self._handling:
            return

        if delivery in self._unacked:
            self._unacked.discard(delivery)
            self._acknowledge(delivery)
            return

        try:
            envelope = parse_envelope(data)
        except ValidationError:
            self._acknowledge(delivery)
            return

        self._handling.add(delivery)
        spawn(self._handle(delivery, envelope))

    async def _handle(self, delivery: str, envelope: DeliveredEnvelope) -> None:
        with suppress(Exception):
            await self._settings.receive(envelope)

        self._handling.discard(delivery)
        self._acknowledge(delivery)

    def _acknowledge(self, delivery: str) -> None:
        if self._socket is None:
            self._unacked.add(delivery)
        else:
            transmit(self._socket, encode_json({"type": "ack", "delivery": delivery}))

    async def _request(
        self,
        reply: type[ReplyT],
        kind: RequestKind,
        body: JsonObject | None = None,
        *,
        envelope: Draft | None = None,
    ) -> ReplyT:
        if self._closed is not None:
            raise self._closed

        frame = RequestFrame(
            kind=kind, ref=self._next_reference(), body=body or {}, envelope=envelope
        )
        wire = encode_json(frame.to_wire())
        if len(wire.encode()) > MAX_FRAME_BYTES:
            raise AgentJamError(
                f"The {kind} frame is too large for the relay's {MAX_FRAME_BYTES} byte limit"
            )

        loop = asyncio.get_running_loop()
        answer: asyncio.Future[ReplyFrame] = loop.create_future()
        self._pending[frame.ref] = Pending(
            frame=frame, wire=wire, queued_at=loop.time(), reply=answer
        )
        if self._socket is not None:
            transmit(self._socket, wire)

        try:
            answered = await answer
        finally:
            self._pending.pop(frame.ref, None)

        if not isinstance(answered, reply):
            raise AgentJamError(
                f"The relay answered a {kind} frame with {answered.type}"
            )

        return answered

    def _fail(self, failure: FailedFrame) -> None:
        pending = self._take(failure.ref)
        if pending is not None:
            self._reject(pending, construct_failure_error(failure, pending.frame))

    def _reject_unreadable(self, message: str | bytes) -> None:
        reference = parse_reference(message)
        pending = None if reference is None else self._take(reference)
        if pending is not None:
            kind = pending.frame.kind
            self._reject(
                pending,
                AgentJamError(
                    f"The relay answered a {kind} frame with one this SDK can't read"
                ),
            )

    def _reject(self, pending: Pending, error: AgentJamError) -> None:
        if not pending.reply.done():
            pending.reply.set_exception(error)

    def _take(self, reference: str) -> Pending | None:
        return self._pending.pop(reference, None)

    def _watch(self, socket: ClientConnection) -> None:
        self._cancel_heartbeat()
        loop = asyncio.get_running_loop()
        self._heartbeat = loop.call_later(
            self._settings.timing.heartbeat_timeout, abort, socket
        )

    def _cancel_heartbeat(self) -> None:
        if self._heartbeat is not None:
            self._heartbeat.cancel()

    def _next_reference(self) -> str:
        self._references += 1

        return str(self._references)
