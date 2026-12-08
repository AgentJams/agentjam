import asyncio
from collections.abc import Awaitable, Callable
from typing import Any

from agentjam import (
    Agent,
    AgentJamError,
    IncomingMessage,
    IncomingTask,
    MemoryRelay,
    MessageReply,
    TaskCanceledError,
)
from tests.helpers import launch

Ask = Callable[[IncomingTask], Awaitable[MessageReply | str]]


async def ask_casually(task: IncomingTask) -> MessageReply | str:
    return await task.send_with_default("Formal or casual?", 0.02, "casual")


async def ask_patiently(task: IncomingTask) -> MessageReply | str:
    return await task.send_with_default("Formal or casual?", 1, "casual")


async def answer_formally(message: IncomingMessage, agent: Agent) -> str:
    return "Formal"


async def answer_never(message: IncomingMessage, agent: Agent) -> str:
    await asyncio.Event().wait()

    return "Formal"


async def ask_alice(
    on_message: Callable[[IncomingMessage, Agent], Awaitable[str]], ask: Ask
) -> tuple[Agent, asyncio.Future[Any]]:
    """Connects a "writer" whose tasks `ask` their requester, and an "alice" answering with `on_message`, along with
    what the first task's question returned or raised."""
    network = MemoryRelay()
    answer: asyncio.Future[Any] = asyncio.get_running_loop().create_future()

    async def write(task: IncomingTask, agent: Agent) -> None:
        try:
            answer.set_result(await ask(task))
        except BaseException as error:
            answer.set_result(error)
            raise

    await launch("writer", network=network, on_task=write)
    alice = await launch("alice", network=network, on_message=on_message)

    return alice, answer


async def test_returns_the_requesters_reply_when_one_comes_in_time() -> None:
    alice, answer = await ask_alice(answer_formally, ask_casually)

    await alice.propose("writer", "Write a toast")
    reply = await answer

    assert isinstance(reply, MessageReply)
    assert reply.text == "Formal"


async def test_returns_the_fallback_once_the_reply_takes_longer_than_the_timeout() -> (
    None
):
    alice, answer = await ask_alice(answer_never, ask_casually)

    await alice.propose("writer", "Write a toast")

    assert await answer == "casual"


async def test_returns_the_fallback_once_the_session_that_proposed_the_task_is_gone() -> (
    None
):
    async def ask_later(task: IncomingTask) -> MessageReply | str:
        await asyncio.sleep(0.01)

        return await ask_patiently(task)

    alice, answer = await ask_alice(answer_formally, ask_later)

    await alice.propose("writer", "Write a toast")
    await alice.close()

    assert await answer == "casual"


async def test_returns_the_fallback_once_the_requesters_on_message_raises() -> None:
    async def answer_failing(message: IncomingMessage, agent: Agent) -> str:
        raise RuntimeError("database is down")

    alice, answer = await ask_alice(answer_failing, ask_casually)

    await alice.propose("writer", "Write a toast")

    assert await answer == "casual"


async def test_returns_the_fallback_once_a_question_passed_up_the_chain_finds_the_session_at_its_top_gone() -> (
    None
):
    network = MemoryRelay()
    left = asyncio.Event()
    answer: asyncio.Future[Any] = asyncio.get_running_loop().create_future()

    async def translate(task: IncomingTask, agent: Agent) -> None:
        await left.wait()
        try:
            answer.set_result(await ask_patiently(task))
        except Exception as error:
            answer.set_result(error)

    async def plan(task: IncomingTask, agent: Agent) -> None:
        await (await agent.propose("translator", task.text)).result()

    await launch("translator", network=network, on_task=translate)
    await launch("planner", network=network, on_task=plan)
    alice = await launch("alice", network=network)

    await alice.propose("planner", "Translate this")
    await asyncio.sleep(0.01)
    await alice.close()
    left.set()

    assert await answer == "casual"


async def test_stops_waiting_once_the_task_is_canceled() -> None:
    cancellations: list[Exception | None] = []

    async def ask(task: IncomingTask) -> MessageReply | str:
        try:
            return await ask_patiently(task)
        except asyncio.CancelledError:
            cancellations.append(task.cancellation)
            raise

    alice, answer = await ask_alice(answer_never, ask)

    task = await alice.propose("writer", "Write a toast")
    await task.cancel("Never mind")

    assert isinstance(await answer, asyncio.CancelledError)
    assert isinstance(cancellations[0], TaskCanceledError)


async def test_raises_any_other_error() -> None:
    async def ask_with_too_many_files(task: IncomingTask) -> MessageReply | str:
        files = [f"note {index}" for index in range(11)]

        return await task.send_with_default(
            "Formal or casual?", 1, "casual", attachments=files
        )

    alice, answer = await ask_alice(answer_never, ask_with_too_many_files)

    await alice.propose("writer", "Write a toast")
    error = await answer

    assert isinstance(error, AgentJamError)
    assert str(error) == "Attach at most 10 files, not 11"
