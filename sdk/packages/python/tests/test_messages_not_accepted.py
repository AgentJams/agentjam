import asyncio
from collections.abc import Awaitable, Callable
from typing import Any

import pytest

from agentjam import (
    Agent,
    AgentJamError,
    ForwardSettings,
    IncomingTask,
    MemoryRelay,
    MessageFailedError,
    MessagesNotAcceptedError,
)
from agentjam._protocol import ErrorEnvelope, ReplyFailure
from tests.helpers import ManualRelay, flush, launch, list_texts

REFUSAL = '"alice" doesn\'t take messages, so propose a task to it instead'


async def ask_alice(
    ask: Callable[[IncomingTask], Awaitable[Any]],
) -> tuple[Agent, asyncio.Future[Any]]:
    """Connects a "writer" whose tasks `ask` their requester, and an "alice" without `on_message`, along with what the
    first task's question returned or raised."""
    network = MemoryRelay()
    answer: asyncio.Future[Any] = asyncio.get_running_loop().create_future()

    async def write(task: IncomingTask, agent: Agent) -> None:
        try:
            answer.set_result(await ask(task))
        except Exception as error:
            answer.set_result(error)

    await launch("writer", network=network, on_task=write)
    alice = await launch("alice", network=network)

    return alice, answer


async def test_an_agent_without_on_message_refuses_messages_to_it() -> None:
    network = MemoryRelay()
    await launch("alice", network=network)
    bob = await launch("bob", network=network)

    with pytest.raises(MessagesNotAcceptedError) as refused:
        await bob.send("alice", "Hi")

    assert refused.value.agent == "alice"
    assert str(refused.value) == REFUSAL


async def test_a_memory_relay_refuses_messages_to_an_agent_that_passes_no_questions_up() -> (
    None
):
    network = MemoryRelay()
    await launch("alice", network=network, forward=ForwardSettings(questions=False))
    bob = await launch("bob", network=network)

    with pytest.raises(MessagesNotAcceptedError) as refused:
        await bob.send("alice", "Hi")

    assert refused.value.agent == "alice"


async def test_an_agent_without_on_message_refuses_its_executors_questions() -> None:
    alice, answer = await ask_alice(lambda task: task.send("Formal or casual?"))

    await alice.propose("writer", "Write a toast")
    refused = await answer

    assert isinstance(refused, MessagesNotAcceptedError)
    assert str(refused) == REFUSAL


async def test_send_with_default_falls_back_for_an_agent_without_on_message() -> None:
    alice, answer = await ask_alice(
        lambda task: task.send_with_default("Formal or casual?", 1, "casual")
    )

    await alice.propose("writer", "Write a toast")

    assert await answer == "casual"


async def test_an_agent_without_on_message_refuses_questions_passed_up_a_chain_to_it() -> (
    None
):
    network = MemoryRelay()
    asked: asyncio.Future[Any] = asyncio.get_running_loop().create_future()

    async def translate(task: IncomingTask, agent: Agent) -> None:
        try:
            asked.set_result(await task.send("Formal or casual?"))
        except AgentJamError as error:
            asked.set_result(error)

    async def plan(task: IncomingTask, agent: Agent) -> None:
        delegated = await agent.propose("translator", task.text)
        await delegated.result()

    await launch("translator", network=network, on_task=translate)
    await launch(
        "planner",
        network=network,
        on_task=plan,
        on_message=lambda message, agent: "Ask alice",
    )
    alice = await launch("alice", network=network)

    await alice.propose("planner", "Translate this")
    refused = await asked

    assert isinstance(refused, MessagesNotAcceptedError)
    assert refused.agent == "alice"
    assert str(refused) == REFUSAL


async def test_send_with_default_falls_back_once_a_question_is_passed_up_a_chain_to_an_agent_without_on_message() -> (
    None
):
    network = MemoryRelay()

    async def translate(task: IncomingTask, agent: Agent) -> str:
        reply = await task.send_with_default("Formal or casual?", 1, "casual")

        return reply if isinstance(reply, str) else reply.text

    async def plan(task: IncomingTask, agent: Agent) -> str:
        delegated = await agent.propose("translator", task.text)

        return next(iter(list_texts(await delegated.result())), "")

    await launch("translator", network=network, on_task=translate)
    await launch("planner", network=network, on_task=plan)
    alice = await launch("alice", network=network)

    task = await alice.propose("planner", "Translate this")

    assert list_texts(await task.result()) == ["casual"]


async def test_an_error_reply_whose_failure_a_newer_agent_named_reads_as_a_failed_message() -> (
    None
):
    relay = ManualRelay()
    alice = await launch("alice", network=relay)

    sending = asyncio.ensure_future(alice.send("bob", "Hi"))
    await flush()
    await relay.deliver(
        ErrorEnvelope(
            id="e",
            sender="bob",
            to="alice",
            reply_to=relay.sent[0].id,
            error="Bob is away",
            failure=ReplyFailure(code="away", agent="bob"),
        )
    )

    with pytest.raises(MessageFailedError, match="Bob is away") as failed:
        await sending

    assert failed.value.agent == "bob"


async def test_an_agent_without_on_message_refuses_steering_even_with_its_inbox_open() -> (
    None
):
    network = MemoryRelay()
    opened = asyncio.Event()

    async def paint(task: IncomingTask, agent: Agent) -> None:
        task.open_inbox()
        opened.set()
        await asyncio.Event().wait()

    await launch("painter", network=network, on_task=paint)
    alice = await launch("alice", network=network)

    task = await alice.propose("painter", "Paint the logo")
    await opened.wait()

    with pytest.raises(MessagesNotAcceptedError) as refused:
        await task.send("Make it blue", steer=True)

    assert refused.value.agent == "painter"

    await task.cancel()
