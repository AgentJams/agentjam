import asyncio
import json
from collections.abc import AsyncIterator, Iterator
from contextlib import suppress
from typing import Any
from unittest.mock import AsyncMock, Mock

import pytest
import respx
from websockets.asyncio.server import Server, ServerConnection, serve
from websockets.exceptions import ConnectionClosed

from agentjam import (
    AccountRevocation,
    Agent,
    DispatchedEvent,
    IncomingTask,
    MemoryRelay,
    OutgoingTask,
    Skill,
    TriggerChoice,
)
from agentjam._errors import AgentJamError
from agentjam._types import Account, JsonObject
from agentjam._utils import spawn
from agentjam.discord import (
    DiscordGateway,
    DiscordIntents,
    connect_discord_gateway,
    discord_triggers,
)
from tests.helpers import drain, launch, wait_until
from tests.sources import AccountSource

API = "https://discord.com/api/v10"

BOT_TOKEN = "bot-token"

READY = {
    "session_id": "session-1",
    "user": {"id": "B1", "username": "helper"},
    "application": {"id": "A1"},
}


def construct_message(**overrides: Any) -> JsonObject:
    return {
        "id": "M1",
        "channel_id": "C1",
        "guild_id": "G1",
        "author": {"id": "U1", "username": "alice"},
        "content": "Can someone review this?",
        "timestamp": "2026-03-02T09:00:00.000000+00:00",
        "mentions": [],
        **overrides,
    }


def construct_interaction(**overrides: Any) -> JsonObject:
    return {
        "id": "I1",
        "token": "interaction-token",
        "type": 2,
        "application_id": "A1",
        "user": {"id": "U1", "username": "alice"},
        "data": {"name": "standup"},
        **overrides,
    }


class FakeGateway:
    """Discord's Gateway, speaking just enough of its protocol.

    It says hello on connect, accepts any identify with READY and any resume with RESUMED, and acknowledges
    heartbeats. `close_on_greeting` refuses the next identify or resume.
    """

    def __init__(self) -> None:
        self.received: list[JsonObject] = []
        self.paths: list[str] = []
        self.heartbeat_interval_ms = 45_000
        self.close_on_greeting: int | None = None
        self._socket: ServerConnection | None = None
        self._sequence = 0
        self._server: Server | None = None

    async def start(self) -> None:
        self._server = await serve(self._handle, "127.0.0.1", 0, ping_interval=None)

    @property
    def url(self) -> str:
        assert self._server is not None, "The fake Gateway isn't started"
        port = next(iter(self._server.sockets)).getsockname()[1]

        return f"ws://127.0.0.1:{port}"

    def sent(self, op: int) -> list[JsonObject]:
        return [payload for payload in self.received if payload["op"] == op]

    async def dispatch(self, kind: str, data: Any) -> None:
        self._sequence += 1
        await self.send({"op": 0, "t": kind, "s": self._sequence, "d": data})

    async def send(self, payload: JsonObject) -> None:
        assert self._socket is not None, "No bot is connected"
        with suppress(ConnectionClosed):
            await self._socket.send(json.dumps(payload))

    async def close(self, code: int, reason: str = "") -> None:
        assert self._socket is not None, "No bot is connected"
        await self._socket.close(code, reason)

    def drop(self) -> None:
        assert self._socket is not None, "No bot is connected"
        self._socket.transport.abort()

    async def stop(self) -> None:
        assert self._server is not None, "The fake Gateway isn't started"
        self._server.close()
        await self._server.wait_closed()

    async def _handle(self, socket: ServerConnection) -> None:
        self._socket = socket
        self.paths.append(socket.request.path if socket.request else "")
        await self.send(
            {"op": 10, "d": {"heartbeat_interval": self.heartbeat_interval_ms}}
        )

        with suppress(ConnectionClosed):
            async for message in socket:
                await self._answer(json.loads(message))

    async def _answer(self, payload: JsonObject) -> None:
        self.received.append(payload)

        match payload["op"]:
            case 1:
                await self.send({"op": 11, "d": None})

            case 2 | 6 if self.close_on_greeting is not None:
                await self.close(self.close_on_greeting, "Refused")

            case 2:
                ready = {**READY, "resume_gateway_url": f"{self.url}/resume"}
                await self.dispatch("READY", ready)

            case 6:
                await self.dispatch("RESUMED", {})

            case _:
                pass


class FakeAgent:
    def __init__(self) -> None:
        self.dispatched: list[DispatchedEvent] = []

    async def dispatch(self, event: DispatchedEvent) -> None:
        self.dispatched.append(event)


@pytest.fixture
async def gateway() -> AsyncIterator[FakeGateway]:
    fake = FakeGateway()
    await fake.start()
    yield fake
    await fake.stop()


@pytest.fixture
def discord(gateway: FakeGateway) -> Iterator[respx.MockRouter]:
    with respx.mock(assert_all_called=False) as router:
        router.get(f"{API}/gateway/bot").respond(json={"url": gateway.url, "shards": 1})
        router.post(url__regex=rf"{API}/interactions/.*").respond(204)
        router.put(f"{API}/applications/A1/commands").respond(200, json=[])
        yield router


@pytest.fixture
def agent() -> FakeAgent:
    return FakeAgent()


@pytest.fixture
def connection() -> AsyncMock:
    return AsyncMock()


@pytest.fixture
async def connect(
    discord: respx.MockRouter, agent: FakeAgent, connection: AsyncMock
) -> AsyncIterator[Any]:
    opened: list[DiscordGateway] = []

    async def open_gateway(**options: Any) -> DiscordGateway:
        options.setdefault("bot_token", BOT_TOKEN)
        gateway = await connect_discord_gateway(agent, connection=connection, **options)
        opened.append(gateway)

        return gateway

    yield open_gateway
    for gateway in opened:
        await gateway.close()


async def test_identifies_with_the_bot_token_and_every_intent_but_guild_members(
    connect: Any, gateway: FakeGateway, discord: respx.MockRouter
) -> None:
    await connect()

    assert discord.calls[0].request.headers["authorization"] == "Bot bot-token"
    assert gateway.paths == ["/?v=10&encoding=json"]
    assert [payload["d"]["token"] for payload in gateway.sent(2)] == [BOT_TOKEN]
    assert gateway.sent(2)[0]["d"]["intents"] == int(
        sum(
            intent
            for intent in DiscordIntents
            if intent is not DiscordIntents.GUILD_MEMBERS
        )
    )
    assert gateway.sent(2)[0]["d"]["properties"]["browser"] == "agentjam"


async def test_dispatches_messages_and_mentions_leaving_out_its_own(
    connect: Any, gateway: FakeGateway, agent: FakeAgent
) -> None:
    await connect()

    await gateway.dispatch(
        "MESSAGE_CREATE", construct_message(author={"id": "B1", "username": "helper"})
    )
    await gateway.dispatch("MESSAGE_CREATE", construct_message())
    await gateway.dispatch(
        "MESSAGE_CREATE",
        construct_message(id="M2", mentions=[{"id": "B1", "username": "helper"}]),
    )

    await wait_until(lambda: len(agent.dispatched) == 3)
    assert agent.dispatched[0] == DispatchedEvent(
        id="M1",
        event_keys=["discord:G1:message:C1", "discord:G1:message"],
        summary="New Discord message from alice",
        data={
            "messageId": "M1",
            "channelId": "C1",
            "guildId": "G1",
            "userId": "U1",
            "username": "alice",
            "text": "Can someone review this?",
            "timestamp": "2026-03-02T09:00:00.000000+00:00",
            "replyTo": None,
        },
    )
    assert [(event.id, event.event_keys) for event in agent.dispatched[1:]] == [
        ("M2", ["discord:G1:message:C1", "discord:G1:message"]),
        ("M2", ["discord:G1:mention:C1", "discord:G1:mention"]),
    ]
    assert agent.dispatched[2].summary == "alice mentioned the bot"


async def test_dispatches_a_direct_message_under_its_senders_key(
    connect: Any, gateway: FakeGateway, agent: FakeAgent
) -> None:
    await connect()
    message = construct_message(message_reference={"message_id": "M0"})
    del message["guild_id"]

    await gateway.dispatch("MESSAGE_CREATE", message)

    await wait_until(lambda: len(agent.dispatched) == 1)
    event = agent.dispatched[0]
    assert event.event_keys == ["discord:@me:directMessage:U1"]
    assert event.summary == "Direct message from alice"
    assert event.data is not None
    assert (event.data["guildId"], event.data["replyTo"]) == (None, "M0")


async def test_defers_a_slash_command_then_dispatches_it_with_the_token(
    connect: Any, gateway: FakeGateway, agent: FakeAgent, discord: respx.MockRouter
) -> None:
    await connect()

    await gateway.dispatch(
        "INTERACTION_CREATE",
        construct_interaction(
            guild_id="G1",
            channel_id="C1",
            user=None,
            member={"user": {"id": "U1", "username": "alice"}},
            data={"name": "standup", "options": [{"name": "team", "value": "web"}]},
        ),
    )

    await wait_until(lambda: len(agent.dispatched) == 1)
    deferral = discord.calls.last.request
    assert str(deferral.url) == f"{API}/interactions/I1/interaction-token/callback"
    assert json.loads(deferral.content) == {"type": 5}
    assert agent.dispatched[0] == DispatchedEvent(
        id="I1",
        event_keys=["discord:G1:command:standup"],
        summary="alice ran /standup",
        data={
            "interactionId": "I1",
            "token": "interaction-token",
            "applicationId": "A1",
            "guildId": "G1",
            "channelId": "C1",
            "userId": "U1",
            "name": "standup",
            "options": [{"name": "team", "value": "web"}],
        },
    )


async def test_files_a_direct_slash_command_under_its_name_and_runner(
    connect: Any, gateway: FakeGateway, agent: FakeAgent
) -> None:
    await connect()

    await gateway.dispatch("INTERACTION_CREATE", construct_interaction())

    await wait_until(lambda: len(agent.dispatched) == 1)
    assert agent.dispatched[0].event_keys == ["discord:@me:command:standup:U1"]


async def test_reports_a_slash_command_discord_refused_to_defer(
    connect: Any, gateway: FakeGateway, agent: FakeAgent, discord: respx.MockRouter
) -> None:
    on_error = Mock()
    discord.post(url__regex=rf"{API}/interactions/.*").respond(
        404, text="Unknown interaction"
    )
    await connect(on_error=on_error)

    await gateway.dispatch("INTERACTION_CREATE", construct_interaction())

    await wait_until(lambda: on_error.called)
    assert str(on_error.call_args.args[0]) == (
        "Discord refused to defer the reply to /standup (status 404): Unknown interaction"
    )
    assert agent.dispatched == []


async def test_dispatches_a_gateway_event_under_its_types_keys_by_session_and_sequence(
    connect: Any, gateway: FakeGateway, agent: FakeAgent
) -> None:
    await connect()
    reaction = {
        "user_id": "U1",
        "channel_id": "C1",
        "message_id": "M1",
        "guild_id": "G1",
        "emoji": {"id": None, "name": "eyes"},
    }

    await gateway.dispatch("MESSAGE_REACTION_ADD", reaction)

    await wait_until(lambda: len(agent.dispatched) == 1)
    assert agent.dispatched[0] == DispatchedEvent(
        id="discord:session-1:2",
        event_keys=[
            "discord:G1:message_reaction_add",
            "discord:G1:message_reaction_add:C1",
        ],
        summary="Discord message_reaction_add by U1 in C1",
        data={
            "type": "message_reaction_add",
            "guildId": "G1",
            "channelId": "C1",
            "userId": "U1",
            "event": reaction,
        },
    )


async def test_files_a_thread_under_its_parent_and_a_server_update_under_the_server(
    connect: Any, gateway: FakeGateway, agent: FakeAgent
) -> None:
    await connect()

    await gateway.dispatch(
        "THREAD_CREATE",
        {"id": "T1", "guild_id": "G1", "parent_id": "C1", "owner_id": "U1"},
    )
    await gateway.dispatch("GUILD_UPDATE", {"id": "G1", "name": "Acme"})

    await wait_until(lambda: len(agent.dispatched) == 2)
    assert [event.event_keys for event in agent.dispatched] == [
        ["discord:G1:thread_create", "discord:G1:thread_create:C1"],
        ["discord:G1:guild_update"],
    ]


async def test_leaves_out_its_own_events_events_outside_a_server_and_types_without_a_trigger(
    connect: Any, gateway: FakeGateway, agent: FakeAgent
) -> None:
    await connect()

    await gateway.dispatch(
        "MESSAGE_REACTION_ADD", {"user_id": "B1", "channel_id": "C1", "guild_id": "G1"}
    )
    await gateway.dispatch(
        "MESSAGE_REACTION_ADD", {"user_id": "U1", "channel_id": "D1"}
    )
    await gateway.dispatch("TYPING_START", {"user_id": "U1", "guild_id": "G1"})
    await gateway.dispatch(
        "GUILD_ROLE_CREATE", {"guild_id": "G1", "role": {"id": "R1"}}
    )

    await wait_until(lambda: len(agent.dispatched) == 1)
    assert agent.dispatched[0].event_keys == ["discord:G1:guild_role_create"]


@pytest.mark.parametrize(
    ("type", "callback_type", "kind", "data"),
    [
        (3, 6, "component", {"custom_id": "approve", "component_type": 2}),
        (5, 5, "modal", {"custom_id": "feedback", "components": []}),
    ],
    ids=["a button click", "a modal submission"],
)
async def test_acknowledges_a_component_or_modal_then_dispatches_it_under_its_custom_id(
    connect: Any,
    gateway: FakeGateway,
    agent: FakeAgent,
    discord: respx.MockRouter,
    type: int,
    callback_type: int,
    kind: str,
    data: JsonObject,
) -> None:
    await connect()

    await gateway.dispatch(
        "INTERACTION_CREATE",
        construct_interaction(
            type=type,
            guild_id="G1",
            channel_id="C1",
            user=None,
            member={"user": {"id": "U1", "username": "alice"}},
            message={"id": "M1"},
            data=data,
        ),
    )

    await wait_until(lambda: len(agent.dispatched) == 1)
    assert json.loads(discord.calls.last.request.content) == {"type": callback_type}
    assert agent.dispatched[0] == DispatchedEvent(
        id="I1",
        event_keys=[f"discord:G1:{kind}:{data['custom_id']}"],
        summary=f"alice used the {kind} {data['custom_id']}",
        data={
            "interactionId": "I1",
            "token": "interaction-token",
            "applicationId": "A1",
            "guildId": "G1",
            "channelId": "C1",
            "userId": "U1",
            "customId": data["custom_id"],
            "messageId": "M1",
            "data": data,
        },
    )


async def test_dispatches_nothing_for_an_interaction_it_doesnt_read(
    connect: Any, gateway: FakeGateway, agent: FakeAgent, discord: respx.MockRouter
) -> None:
    await connect()

    await gateway.dispatch("INTERACTION_CREATE", construct_interaction(type=4))
    await gateway.dispatch(
        "INTERACTION_CREATE", construct_interaction(id="I2", type=3, data={})
    )
    await gateway.dispatch(
        "INTERACTION_CREATE", construct_interaction(id="I3", type=2, data={})
    )
    await gateway.dispatch(
        "INTERACTION_CREATE", construct_interaction(id="I4", user=None, member=None)
    )
    await gateway.dispatch("GUILD_ROLE_DELETE", {"guild_id": "G1", "role_id": "R1"})

    await wait_until(lambda: len(agent.dispatched) == 1)
    assert len(discord.calls) == 1


async def test_ends_the_grants_of_a_server_the_bot_was_removed_from(
    connect: Any, gateway: FakeGateway, connection: AsyncMock
) -> None:
    await connect()

    await gateway.dispatch("GUILD_DELETE", {"id": "G2", "unavailable": True})
    await gateway.dispatch("GUILD_DELETE", {"id": "G1"})

    await wait_until(lambda: connection.revoke_account.called)
    connection.revoke_account.assert_awaited_once_with(
        AccountRevocation(id="G1", reason="The bot was removed from the Discord server")
    )


async def test_heartbeats_with_the_last_sequence_and_when_discord_asks(
    connect: Any, gateway: FakeGateway
) -> None:
    gateway.heartbeat_interval_ms = 20
    await connect()
    await gateway.dispatch("MESSAGE_CREATE", construct_message())

    await wait_until(lambda: 2 in [payload["d"] for payload in gateway.sent(1)])
    gateway.heartbeat_interval_ms = 45_000
    beats = len(gateway.sent(1))
    await gateway.send({"op": 1, "d": None})

    await wait_until(lambda: len(gateway.sent(1)) > beats)


@pytest.mark.parametrize("interruption", ["drop", "reconnect"])
async def test_resumes_the_session_at_its_resume_url(
    connect: Any, gateway: FakeGateway, interruption: str
) -> None:
    await connect()
    await gateway.dispatch("MESSAGE_CREATE", construct_message())

    if interruption == "drop":
        gateway.drop()
    else:
        await gateway.send({"op": 7, "d": None})

    await wait_until(lambda: len(gateway.sent(6)) == 1)
    assert gateway.paths == ["/?v=10&encoding=json", "/resume?v=10&encoding=json"]
    assert gateway.sent(6)[0]["d"] == {
        "token": BOT_TOKEN,
        "session_id": "session-1",
        "seq": 2,
    }


async def test_identifies_again_once_discord_times_the_session_out(
    connect: Any, gateway: FakeGateway
) -> None:
    await connect()

    await gateway.close(4009, "Session timed out")

    await wait_until(lambda: len(gateway.sent(2)) == 2)
    assert gateway.paths == ["/?v=10&encoding=json", "/?v=10&encoding=json"]


async def test_identifies_again_once_discord_cant_resume_the_session(
    connect: Any, gateway: FakeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    delay = Mock(return_value=0.05)
    monkeypatch.setattr("agentjam._discord_gateway.compute_identify_delay", delay)
    await connect()

    await gateway.send({"op": 9, "d": False})

    await wait_until(lambda: len(gateway.sent(2)) == 2)
    assert delay.called
    assert gateway.sent(6) == []


@pytest.mark.parametrize(
    ("code", "message"),
    [
        (4004, "Discord refused the bot token (close code 4004: Refused)"),
        (4014, "Discord refused a privileged intent the bot isn't allowed"),
    ],
)
async def test_raises_when_discord_closes_the_gateway_for_good(
    connect: Any, gateway: FakeGateway, code: int, message: str
) -> None:
    gateway.close_on_greeting = code

    with pytest.raises(
        AgentJamError, match=message.replace("(", r"\(").replace(")", r"\)")
    ):
        await connect()

    assert len(gateway.paths) == 1


async def test_reports_a_gateway_closed_for_good_after_connecting(
    connect: Any, gateway: FakeGateway
) -> None:
    on_error = Mock()
    await connect(on_error=on_error)

    await gateway.close(4004, "Authentication failed")

    await wait_until(lambda: on_error.called)
    assert str(on_error.call_args.args[0]) == (
        "Discord refused the bot token (close code 4004: Authentication failed)"
    )
    assert len(gateway.paths) == 1


async def test_registers_the_slash_commands_once_discord_accepts_the_bot(
    connect: Any, discord: respx.MockRouter
) -> None:
    commands = [{"name": "standup", "description": "Runs the standup"}]

    await connect(commands=commands)

    registration = discord.calls.last.request
    assert (registration.method, str(registration.url)) == (
        "PUT",
        f"{API}/applications/A1/commands",
    )
    assert registration.headers["authorization"] == "Bot bot-token"
    assert json.loads(registration.content) == commands


async def test_closes_the_gateway_when_discord_refuses_the_commands(
    connect: Any, gateway: FakeGateway, discord: respx.MockRouter
) -> None:
    discord.put(f"{API}/applications/A1/commands").respond(400, text="Invalid name")

    with pytest.raises(
        AgentJamError, match="Discord refused to register the slash commands"
    ):
        await connect(commands=[{"name": "Not valid"}])

    await asyncio.sleep(0.05)
    assert len(gateway.paths) == 1


async def test_reads_the_bot_token_from_the_environment_and_needs_one(
    connect: Any, gateway: FakeGateway, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("DISCORD_BOT_TOKEN", "env-token")
    await connect(bot_token=None)
    monkeypatch.delenv("DISCORD_BOT_TOKEN")

    with pytest.raises(
        AgentJamError, match="needs a bot_token option or the DISCORD_BOT_TOKEN"
    ):
        await connect(bot_token=None)

    assert gateway.sent(2)[0]["d"]["token"] == "env-token"


async def test_stops_reconnecting_once_closed(
    connect: Any, gateway: FakeGateway
) -> None:
    opened = await connect()

    await opened.close()
    await asyncio.sleep(0.05)

    assert len(gateway.paths) == 1


class DiscordServer(AccountSource):
    async def revoke_account(self, revocation: AccountRevocation) -> None:
        pass


async def test_runs_each_schedule_watching_mentions_with_what_it_needs_to_reply(
    discord: respx.MockRouter, gateway: FakeGateway
) -> None:
    executed: list[IncomingTask] = []
    server = DiscordServer(
        "discord", ["identify"], Account(id="G1", subject="U1"), "discord-1"
    )
    assistant_skill = Skill(
        name="assistant",
        description="Answers questions in Discord",
        triggers=discord_triggers(server),
        connections=[server],
    )

    def perform(task: IncomingTask, agent: Agent) -> str:
        executed.append(task)

        return "Replied in the channel"

    relay = MemoryRelay()
    assistant = await launch(
        "assistant", network=relay, skills=[assistant_skill], on_task=perform
    )
    alice = await launch("alice", network=relay)
    bot = await connect_discord_gateway(
        assistant, connection=server, bot_token=BOT_TOKEN
    )

    schedule = await alice.schedule(
        "assistant",
        "Answer questions in #launch",
        skill="assistant",
        trigger=TriggerChoice(name="mention", config={"channel": "C1"}),
    )
    runs: list[OutgoingTask] = []
    spawn(drain(schedule.runs(), runs))
    await gateway.dispatch("MESSAGE_CREATE", construct_message())
    await gateway.dispatch(
        "MESSAGE_CREATE",
        construct_message(id="M2", mentions=[{"id": "B1", "username": "helper"}]),
    )
    await wait_until(lambda: len(runs) == 1)

    assert [
        task.event.data["messageId"]
        for task in executed
        if task.event and task.event.data
    ] == ["M2"]
    assert [(run.event.id, run.event.summary) for run in runs if run.event] == [
        ("M2", "alice mentioned the bot")
    ]

    await bot.close()
