import asyncio
import json
import os
import random
import sys
from collections.abc import Callable
from contextlib import suppress
from dataclasses import dataclass
from enum import IntFlag
from typing import Any, Protocol
from urllib.parse import urlsplit, urlunsplit

import httpx
from pydantic import Field
from websockets.asyncio.client import ClientConnection, connect
from websockets.exceptions import ConnectionClosed, InvalidHandshake

from agentjam._discord_events import (
    DIRECT_SCOPE,
    GatewayDelivery,
    construct_discord_key,
    read_gateway_event,
)
from agentjam._discord_interactions import (
    DiscordInteraction,
    DiscordModel,
    DiscordUser,
    ReadInteraction,
    read_interaction,
)
from agentjam._errors import AgentJamError
from agentjam._models import WireModel
from agentjam._polling import log_error
from agentjam._providers import AccountRevocation
from agentjam._types import DispatchedEvent, JsonObject
from agentjam._utils import encode_json, spawn

DISCORD_API = "https://discord.com/api/v10"


class DiscordIntents(IntFlag):
    """The Gateway intents `connect_discord_gateway()` can ask for, which decide the events Discord sends the bot."""

    GUILDS = 1 << 0
    GUILD_MEMBERS = 1 << 1
    """Privileged, and left out by default: enable it on the Developer Portal's Bot page to watch members join, change and leave."""
    GUILD_MODERATION = 1 << 2
    GUILD_EXPRESSIONS = 1 << 3
    GUILD_INTEGRATIONS = 1 << 4
    GUILD_WEBHOOKS = 1 << 5
    GUILD_INVITES = 1 << 6
    GUILD_VOICE_STATES = 1 << 7
    GUILD_MESSAGES = 1 << 9
    GUILD_MESSAGE_REACTIONS = 1 << 10
    DIRECT_MESSAGES = 1 << 12
    MESSAGE_CONTENT = 1 << 15
    """Privileged: enable it on the Developer Portal's Bot page, or Discord sends messages without their text."""
    GUILD_SCHEDULED_EVENTS = 1 << 16
    AUTO_MODERATION_CONFIGURATION = 1 << 20
    AUTO_MODERATION_EXECUTION = 1 << 21
    GUILD_MESSAGE_POLLS = 1 << 24


class Dispatcher(Protocol):
    async def dispatch(self, event: DispatchedEvent) -> None: ...


class AccountRevoker(Protocol):
    async def revoke_account(self, revocation: AccountRevocation) -> None: ...


class DiscordMessageData(WireModel):
    """A Discord message, as the `task.event.data` of a `message`, `mention` or `directMessage` run."""

    message_id: str
    channel_id: str
    guild_id: str | None
    """The server's id, or None for a direct message."""
    user_id: str
    username: str
    text: str
    timestamp: str
    reply_to: str | None
    """The id of the message this one replies to, if any."""


class DiscordReference(DiscordModel):
    message_id: str | None = None


class DiscordMessage(DiscordModel):
    id: str
    channel_id: str
    guild_id: str | None = None
    author: DiscordUser
    content: str
    timestamp: str
    mentions: list[DiscordUser] = Field(default_factory=list)
    message_reference: DiscordReference | None = None


@dataclass(frozen=True, kw_only=True)
class GatewaySession:
    id: str
    resume_url: str


@dataclass(frozen=True, kw_only=True)
class GatewaySettings:
    dispatcher: Dispatcher
    connection: AccountRevoker
    url: str
    token: str
    intents: int
    on_error: Callable[[Exception], None]


class Opcode:
    DISPATCH = 0
    HEARTBEAT = 1
    IDENTIFY = 2
    RESUME = 6
    RECONNECT = 7
    INVALID_SESSION = 9
    HELLO = 10
    HEARTBEAT_ACK = 11


ABNORMAL_CLOSURE = 1006

RESUMABLE_CLOSE_CODE = 4000
"""Any close code but 1000 and 1001 keeps the session, so the next connection can resume it."""

FATAL_CLOSE_REASONS = {
    4004: "Discord refused the bot token",
    4010: "Discord refused the Gateway's shard",
    4011: "Discord requires sharding for a bot in this many servers",
    4012: "Discord refused the Gateway's API version",
    4013: "Discord refused the intents",
    4014: "Discord refused a privileged intent the bot isn't allowed, so enable it on the Developer Portal's Bot page or leave it out of `intents`",
}

SESSION_RESET_CODES = {4007, 4009}

MAX_RETRY_DELAY = 60.0


def compute_backoff(failures: int) -> float:
    if failures == 0:
        return 0.0

    return min(MAX_RETRY_DELAY, 2.0 ** (failures - 1)) * (0.5 + random.random() / 2)


def compute_identify_delay() -> float:
    return 1 + random.random() * 4


def construct_gateway_url(url: str) -> str:
    parts = urlsplit(url)

    return urlunsplit(
        parts._replace(path=parts.path or "/", query="v=10&encoding=json")
    )


def read_message_events(
    message: DiscordMessage, bot_user_id: str
) -> list[DispatchedEvent]:
    if message.author.id == bot_user_id:
        return []

    data = DiscordMessageData(
        message_id=message.id,
        channel_id=message.channel_id,
        guild_id=message.guild_id,
        user_id=message.author.id,
        username=message.author.username,
        text=message.content,
        timestamp=message.timestamp,
        reply_to=message.message_reference.message_id
        if message.message_reference
        else None,
    ).model_dump(mode="json")
    guild, channel, author = message.guild_id, message.channel_id, message.author

    if guild is None:
        return [
            DispatchedEvent(
                id=message.id,
                event_keys=[
                    construct_discord_key(DIRECT_SCOPE, "directMessage", author.id)
                ],
                summary=f"Direct message from {author.username}",
                data=data,
            )
        ]

    posted = DispatchedEvent(
        id=message.id,
        event_keys=[
            construct_discord_key(guild, "message", channel),
            construct_discord_key(guild, "message"),
        ],
        summary=f"New Discord message from {author.username}",
        data=data,
    )
    if not any(mention.id == bot_user_id for mention in message.mentions):
        return [posted]

    mentioned = DispatchedEvent(
        id=message.id,
        event_keys=[
            construct_discord_key(guild, "mention", channel),
            construct_discord_key(guild, "mention"),
        ],
        summary=f"{author.username} mentioned the bot",
        data=data,
    )

    return [posted, mentioned]


async def request_discord(
    method: str, path: str, refusal: str, **options: Any
) -> httpx.Response:
    async with httpx.AsyncClient() as client:
        response = await client.request(method, f"{DISCORD_API}{path}", **options)

    if not response.is_success:
        raise AgentJamError(
            f"{refusal} (status {response.status_code}): {response.text}"
        )

    return response


async def get_gateway_url(token: str) -> str:
    response = await request_discord(
        "GET",
        "/gateway/bot",
        "Discord refused to share its Gateway's address",
        headers={"authorization": f"Bot {token}"},
    )

    return str(response.json()["url"])


async def register_commands(
    token: str, application_id: str, commands: list[JsonObject]
) -> None:
    await request_discord(
        "PUT",
        f"/applications/{application_id}/commands",
        "Discord refused to register the slash commands",
        headers={"authorization": f"Bot {token}"},
        json=commands,
    )


async def defer_reply(interaction: DiscordInteraction, read: ReadInteraction) -> None:
    await request_discord(
        "POST",
        f"/interactions/{interaction.id}/{interaction.token}/callback",
        f"Discord refused to defer the reply to {read.subject}",
        json={"type": read.callback_type},
    )


class DiscordGateway:
    """A connection to Discord's Gateway, which dispatches the bot's events until it's closed.

    It holds one session, reconnecting and resuming it until it's closed or Discord refuses it for good.
    """

    def __init__(self, settings: GatewaySettings) -> None:
        self._settings = settings
        self._session: GatewaySession | None = None
        self._sequence: int | None = None
        self._bot_user_id = ""
        self._application_id = ""
        self._socket: ClientConnection | None = None
        self._heartbeat: asyncio.Task[None] | None = None
        self._acknowledged = True
        self._failures = 0
        self._next_delay: float | None = None
        self._connected = False
        self._closed = False
        self._ready: asyncio.Future[None] = asyncio.get_running_loop().create_future()
        self._runner: asyncio.Task[None] | None = None

    async def close(self) -> None:
        """Disconnects from the Gateway, returning once the socket closed."""
        self._closed = True
        if self._socket is not None:
            await self._socket.close(1000)

        if self._runner is not None:
            self._runner.cancel()
            with suppress(asyncio.CancelledError):
                await self._runner

    async def _open(self) -> str:
        """Connects, returning the app's id once Discord accepts the bot, or raising if it refuses the bot for good."""
        self._runner = spawn(self._run())
        await self._ready

        return self._application_id

    async def _run(self) -> None:
        while not self._closed:
            code, reason = await self._hold_connection()
            if self._closed:
                return

            fatal_reason = FATAL_CLOSE_REASONS.get(code)
            if fatal_reason is not None:
                detail = f": {reason}" if reason else ""
                self._lose(AgentJamError(f"{fatal_reason} (close code {code}{detail})"))
                return

            if code in SESSION_RESET_CODES:
                self._forget_session()

            delay = (
                self._next_delay
                if self._next_delay is not None
                else compute_backoff(self._failures)
            )
            self._next_delay = None
            self._failures += 1
            await asyncio.sleep(delay)

    async def _hold_connection(self) -> tuple[int, str]:
        url = self._session.resume_url if self._session else self._settings.url

        try:
            async with connect(
                construct_gateway_url(url), ping_interval=None, max_size=None
            ) as socket:
                self._socket = socket
                with suppress(ConnectionClosed):
                    async for message in socket:
                        self._receive(socket, json.loads(message))

            return socket.close_code or ABNORMAL_CLOSURE, socket.close_reason or ""
        except (OSError, InvalidHandshake, TimeoutError):
            return ABNORMAL_CLOSURE, ""
        finally:
            self._socket = None
            if self._heartbeat is not None:
                self._heartbeat.cancel()

    def _send(self, socket: ClientConnection, op: int, data: Any) -> None:
        async def send() -> None:
            with suppress(ConnectionClosed):
                await socket.send(encode_json({"op": op, "d": data}))

        spawn(send())

    def _receive(self, socket: ClientConnection, payload: JsonObject) -> None:
        if isinstance(payload.get("s"), int):
            self._sequence = payload["s"]

        match payload["op"]:
            case Opcode.HELLO:
                self._start_heartbeat(socket, payload["d"]["heartbeat_interval"] / 1000)
                self._greet(socket)

            case Opcode.HEARTBEAT_ACK:
                self._acknowledged = True

            case Opcode.HEARTBEAT:
                self._beat(socket)

            case Opcode.RECONNECT:
                spawn(socket.close(RESUMABLE_CLOSE_CODE))

            case Opcode.INVALID_SESSION:
                if payload["d"] is not True:
                    self._forget_session()
                    self._next_delay = compute_identify_delay()

                spawn(socket.close(RESUMABLE_CLOSE_CODE))

            case Opcode.DISPATCH:
                self._handle(payload.get("t") or "", payload["d"])

            case _:
                pass

    def _greet(self, socket: ClientConnection) -> None:
        token = self._settings.token

        if self._session is not None:
            self._send(
                socket,
                Opcode.RESUME,
                {"token": token, "session_id": self._session.id, "seq": self._sequence},
            )
            return

        properties = {"os": sys.platform, "browser": "agentjam", "device": "agentjam"}
        self._send(
            socket,
            Opcode.IDENTIFY,
            {
                "token": token,
                "intents": self._settings.intents,
                "properties": properties,
            },
        )

    def _start_heartbeat(self, socket: ClientConnection, interval: float) -> None:
        async def beat_repeatedly() -> None:
            await asyncio.sleep(interval * random.random())

            while True:
                if not self._acknowledged:
                    socket.transport.abort()
                    return

                self._beat(socket)
                await asyncio.sleep(interval)

        if self._heartbeat is not None:
            self._heartbeat.cancel()

        self._acknowledged = True
        self._heartbeat = spawn(beat_repeatedly())

    def _beat(self, socket: ClientConnection) -> None:
        self._acknowledged = False
        self._send(socket, Opcode.HEARTBEAT, self._sequence)

    def _handle(self, kind: str, data: JsonObject) -> None:
        match kind:
            case "READY":
                self._attach(data)

            case "RESUMED":
                self._failures = 0

            case "MESSAGE_CREATE":
                message = DiscordMessage.model_validate(data)
                for event in read_message_events(message, self._bot_user_id):
                    spawn(self._dispatch(event))

            case "INTERACTION_CREATE":
                spawn(self._answer_interaction(DiscordInteraction.model_validate(data)))

            case "GUILD_DELETE":
                if not data.get("unavailable"):
                    spawn(self._revoke_guild(data["id"]))

            case _:
                session = self._session.id if self._session else None
                delivery = GatewayDelivery(
                    id=f"discord:{session}:{self._sequence}",
                    bot_user_id=self._bot_user_id,
                )
                for event in read_gateway_event(kind, data, delivery):
                    spawn(self._dispatch(event))

    def _attach(self, ready: JsonObject) -> None:
        self._session = GatewaySession(
            id=ready["session_id"], resume_url=ready["resume_gateway_url"]
        )
        self._bot_user_id = ready["user"]["id"]
        self._application_id = ready["application"]["id"]
        self._failures = 0
        self._connected = True
        if not self._ready.done():
            self._ready.set_result(None)

    async def _dispatch(self, event: DispatchedEvent) -> None:
        try:
            await self._settings.dispatcher.dispatch(event)
        except Exception as error:
            self._settings.on_error(error)

    async def _answer_interaction(self, interaction: DiscordInteraction) -> None:
        read = read_interaction(interaction)
        if read is None:
            return

        try:
            await defer_reply(interaction, read)
        except Exception as error:
            self._settings.on_error(error)
            return

        await self._dispatch(read.event)

    async def _revoke_guild(self, guild: str) -> None:
        revocation = AccountRevocation(
            id=guild, reason="The bot was removed from the Discord server"
        )

        try:
            await self._settings.connection.revoke_account(revocation)
        except Exception as error:
            self._settings.on_error(error)

    def _forget_session(self) -> None:
        self._session = None
        self._sequence = None

    def _lose(self, error: AgentJamError) -> None:
        self._closed = True
        if self._connected:
            self._settings.on_error(error)
        elif not self._ready.done():
            self._ready.set_exception(error)


DEFAULT_INTENTS = sum(
    intent for intent in DiscordIntents if intent is not DiscordIntents.GUILD_MEMBERS
)


async def connect_discord_gateway(
    agent: Dispatcher,
    *,
    connection: AccountRevoker,
    bot_token: str | None = None,
    intents: int = DEFAULT_INTENTS,
    commands: list[JsonObject] | None = None,
    on_error: Callable[[Exception], None] = log_error,
) -> DiscordGateway:
    """Connects the bot to Discord's Gateway and dispatches its events to `agent`, under the keys `discord_triggers()` use.

    It dispatches messages and mentions in servers, and direct messages, leaving out the bot's own. It defers the reply
    to each slash command within Discord's three seconds, so the run can answer it, and ends the grants of a server once
    the bot is removed from it. It heartbeats, and reconnects and resumes the session when the socket drops. Every
    instance of the agent can connect one, since the relay starts one run per event.

    Args:
        agent: The connected agent whose skills declare `discord_triggers()`.
        connection: The skill's Discord connection, whose grants of a server end once the bot is removed from it.
        bot_token: The bot token on the Developer Portal's Bot page. Defaults to `DISCORD_BOT_TOKEN`.
        intents: The `DiscordIntents` to ask for, combined with `|`. Defaults to every one but the privileged `GUILD_MEMBERS`.
        commands: The slash commands to register for the app once connected, replacing the ones registered before.
        on_error: Handles an event that couldn't be dispatched, or a Gateway that closed for good. Defaults to logging it.

    Returns:
        The Gateway, once Discord accepted the bot and the commands are registered.

    Raises:
        AgentJamError: If there's no bot token, or Discord refuses it, an intent, or the commands.
    """
    token = bot_token or os.environ.get("DISCORD_BOT_TOKEN")
    if not token:
        raise AgentJamError(
            "connect_discord_gateway() needs a bot_token option or the DISCORD_BOT_TOKEN environment variable"
        )

    settings = GatewaySettings(
        dispatcher=agent,
        connection=connection,
        url=await get_gateway_url(token),
        token=token,
        intents=int(intents),
        on_error=on_error,
    )
    gateway = DiscordGateway(settings)
    application_id = await gateway._open()

    if commands is not None:
        try:
            await register_commands(token, application_id, commands)
        except AgentJamError:
            await gateway.close()
            raise

    return gateway
