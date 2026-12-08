import asyncio

import pytest

from agentjam import (
    Agent,
    AgentCard,
    AgentJamError,
    AgentNotFoundError,
    IncomingMessage,
    MemoryRelay,
    MessageFailedError,
    MessagesNotAcceptedError,
    Skill,
    SkillCard,
    TimeoutError,
)
from agentjam._protocol import MessageEnvelope, ReplyEnvelope
from tests.helpers import ManualRelay, card, flush, join, launch, sleep, wait_until


async def reply_never(message: IncomingMessage, agent: Agent) -> str:
    never: asyncio.Future[str] = asyncio.get_running_loop().create_future()

    return await never


async def test_connect_advertises_the_agents_card_so_others_can_find_it() -> None:
    relay = MemoryRelay()
    skills = [Skill(name="translate", description="Translate text into French")]

    translator = await launch(
        "translator", description="Translates text", skills=skills, network=relay
    )

    alice = await launch("alice", description="A user", network=relay)

    assert translator.card == AgentCard(
        name="translator",
        description="Translates text",
        skills=[SkillCard(name="translate", description="Translate text into French")],
    )

    assert await alice.find(skill="translate") == [translator.card]


async def test_connect_leaves_the_calling_agent_out_of_find_results() -> None:
    relay = MemoryRelay()
    alice = await launch("alice", description="A user", network=relay)

    await launch("bob", description="Another user", network=relay)

    assert [agent.name for agent in await alice.find()] == ["bob"]


async def test_connect_rejects_a_name_that_is_already_taken() -> None:
    relay = MemoryRelay()
    await launch("alice", description="A user", network=relay)

    with pytest.raises(AgentJamError):
        await launch("alice", description="Impostor", network=relay)


async def test_connect_unregisters_the_agent_on_close() -> None:
    relay = MemoryRelay()
    alice = await launch("alice", description="A user", network=relay)
    bob = await launch("bob", description="Another user", network=relay)

    await bob.close()

    assert await alice.find() == []


async def test_send_resolves_with_the_recipients_reply() -> None:
    relay = MemoryRelay()
    await launch(
        "greeter",
        description="Greets people",
        network=relay,
        on_message=lambda message, agent: f"Hello, {message.text}!",
    )

    alice = await launch("alice", description="A user", network=relay)

    reply = await alice.send("greeter", "Alice")

    assert (reply.sender, reply.to, reply.text) == ("greeter", "alice", "Hello, Alice!")
    assert isinstance(reply.conversation_id, str)


async def test_send_passes_the_receiving_agent_to_on_message() -> None:
    relay = MemoryRelay()
    await launch(
        "echo",
        description="Echoes its own name",
        network=relay,
        on_message=lambda message, agent: agent.name,
    )

    alice = await launch("alice", description="A user", network=relay)

    assert (await alice.send("echo", "who are you?")).text == "echo"


async def test_send_passes_on_message_the_conversations_earlier_turns() -> None:
    relay = MemoryRelay()
    received: list[IncomingMessage] = []

    def count_turns(message: IncomingMessage, agent: Agent) -> str:
        received.append(message)

        return f"turn {len(message.history) // 2 + 1}"

    await launch(
        "counter", description="Counts turns", network=relay, on_message=count_turns
    )

    alice = await launch("alice", description="A user", network=relay)

    first = await alice.send("counter", "one")
    second = await alice.send("counter", "two", conversation_id=first.conversation_id)

    fresh = await alice.send("counter", "three")

    assert [first.text, second.text, fresh.text] == ["turn 1", "turn 2", "turn 1"]
    assert [message.text for message in received[1].history] == ["one", "turn 1"]
    assert fresh.conversation_id != first.conversation_id


async def test_send_rejects_when_the_recipient_has_no_on_message_handler() -> None:
    relay = MemoryRelay()
    await launch("mute", description="Never replies", network=relay)
    alice = await launch("alice", description="A user", network=relay)

    with pytest.raises(MessagesNotAcceptedError) as refused:
        await alice.send("mute", "hi")

    assert (
        str(refused.value)
        == '"mute" doesn\'t take messages, so propose a task to it instead'
    )


async def test_send_rejects_with_the_recipients_error_when_on_message_raises() -> None:
    relay = MemoryRelay()

    def fail(message: IncomingMessage, agent: Agent) -> str:
        raise RuntimeError("database is down")

    await launch("broken", description="Always fails", network=relay, on_message=fail)

    alice = await launch("alice", description="A user", network=relay)

    with pytest.raises(MessageFailedError, match="database is down") as failed:
        await alice.send("broken", "hi")

    assert failed.value.agent == "broken"


async def test_send_rejects_messages_to_unknown_agents_saying_the_username_or_agent_name_is_wrong() -> (
    None
):
    relay = MemoryRelay()
    alice = await launch("alice", description="A user", network=relay)

    with pytest.raises(AgentNotFoundError) as raised:
        await alice.send("ada/ghost", "hi")

    assert str(raised.value) == (
        'No agent named "ada/ghost" is connected. Either the username or the agent name is wrong (agents are addressed as username/agent-name), or the agent is offline'
    )


async def test_send_times_out_when_no_reply_arrives() -> None:
    relay = MemoryRelay()
    await launch(
        "slow", description="Never finishes", network=relay, on_message=reply_never
    )

    alice = await launch("alice", description="A user", network=relay, timeout=0.02)

    with pytest.raises(TimeoutError):
        await alice.send("slow", "hi")


async def test_send_drops_the_request_when_its_caller_is_cancelled() -> None:
    relay = MemoryRelay()
    await launch(
        "slow", description="Never finishes", network=relay, on_message=reply_never
    )

    alice = await launch("alice", description="A user", network=relay)

    reply = asyncio.create_task(alice.send("slow", "hi", idempotency_key="k"))
    await flush()
    reply.cancel()

    with pytest.raises(asyncio.CancelledError):
        await reply

    retry = asyncio.create_task(alice.send("slow", "hi", idempotency_key="k"))
    await flush()

    assert not retry.done()

    retry.cancel()
    with pytest.raises(asyncio.CancelledError):
        await retry


async def test_send_rejects_pending_requests_when_the_sender_closes() -> None:
    relay = MemoryRelay()
    await launch(
        "slow", description="Never finishes", network=relay, on_message=reply_never
    )

    alice = await launch("alice", description="A user", network=relay)

    reply = asyncio.create_task(alice.send("slow", "hi"))
    await flush()
    await alice.close()

    with pytest.raises(AgentJamError, match="alice disconnected"):
        await reply


async def test_send_answers_a_retried_idempotency_key_without_handling_it_again() -> (
    None
):
    relay = MemoryRelay()
    calls = 0

    def count_calls(message: IncomingMessage, agent: Agent) -> str:
        nonlocal calls
        calls += 1

        return f"call {calls}"

    await launch("counter", network=relay, on_message=count_calls)
    alice = await launch("alice", network=relay)

    first = await alice.send("counter", "hi", idempotency_key="k")
    retry = await alice.send("counter", "hi", idempotency_key="k")

    assert [first.text, retry.text] == ["call 1", "call 1"]
    assert retry.id == first.id


async def test_send_rejects_reusing_an_idempotency_key_while_its_request_is_pending() -> (
    None
):
    relay = MemoryRelay()
    await launch("slow", network=relay, on_message=reply_never)
    alice = await launch("alice", network=relay, timeout=0.05)

    pending = asyncio.create_task(alice.send("slow", "hi", idempotency_key="k"))
    await flush()

    with pytest.raises(
        AgentJamError, match='A request with idempotency key "k" is already pending'
    ):
        await alice.send("slow", "hi", idempotency_key="k")

    with pytest.raises(TimeoutError):
        await pending


async def test_send_rejects_pending_requests_when_the_recipient_disconnects() -> None:
    relay = MemoryRelay()
    slow = await launch("slow", network=relay, on_message=reply_never)
    alice = await launch("alice", network=relay)

    reply = asyncio.create_task(alice.send("slow", "hi"))
    await flush()
    await slow.close()

    with pytest.raises(AgentNotFoundError):
        await reply


async def test_send_reports_replies_it_cant_deliver_through_on_error() -> None:
    relay = MemoryRelay()
    errors: list[Exception] = []

    async def reply_late(message: IncomingMessage, agent: Agent) -> str:
        await sleep(0.01)

        return "Anyone there?"

    await launch("slow", network=relay, on_error=errors.append, on_message=reply_late)
    client = await join(relay, card("client"))

    await client.connection.send(
        MessageEnvelope(id="m", to="slow", conversation_id="c", text="hi")
    )

    await flush()
    await client.connection.close()

    await wait_until(
        lambda: any(isinstance(error, AgentNotFoundError) for error in errors)
    )


async def test_send_acknowledges_a_message_once_its_reply_is_sent() -> None:
    relay = ManualRelay()
    await launch("echo", network=relay, on_message=lambda message, agent: message.text)

    await relay.deliver(
        MessageEnvelope(
            id="m",
            sender="alice",
            to="echo",
            conversation_id="c",
            text="hi",
            history=[],
        )
    )

    assert len(relay.sent) == 1
    assert isinstance(reply := relay.sent[0], ReplyEnvelope)
    assert (reply.reply_to, reply.text) == ("m", "hi")


async def test_send_ignores_replies_spoofed_by_a_different_agent() -> None:
    relay = ManualRelay()
    alice = await launch("alice", network=relay)

    reply = asyncio.create_task(alice.send("bob", "hi"))
    await wait_until(lambda: len(relay.sent) == 1)
    request_id = relay.sent[0].id

    await relay.deliver(
        ReplyEnvelope(
            id="fake", sender="mallory", to="alice", reply_to=request_id, text="spoofed"
        )
    )

    await relay.deliver(
        ReplyEnvelope(
            id="real", sender="bob", to="alice", reply_to=request_id, text="genuine"
        )
    )

    assert (await reply).text == "genuine"
