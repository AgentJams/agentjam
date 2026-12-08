import asyncio
from dataclasses import dataclass
from unittest.mock import ANY

from agentjam import (
    Agent,
    IncomingTask,
    MemoryRelay,
    OutgoingTask,
    Relay,
    Skill,
    create,
)
from agentjam._agent_options import OnTask
from agentjam._protocol import DrainDraft
from tests.helpers import ManualRelay, launch, launched, list_texts, sleep

TRANSLATE = Skill(name="translate", description="Translates a text", resumable=True)


@dataclass
class RunningTask:
    network: MemoryRelay
    bob: Agent
    alice: Agent
    task: OutgoingTask
    finish: asyncio.Future[str]


async def read_text(task: OutgoingTask) -> str:
    [text] = list_texts(await task.result())

    return text


async def connect_bob(network: Relay, on_task: OnTask) -> Agent:
    """Connects another session of "bob", creating the agent if it doesn't exist yet."""
    handle = await create(
        "bob", description="Bob", skills=[TRANSLATE], network=network, upsert=True
    )

    bob = await handle.connect(on_task=on_task)
    launched.append(bob)

    return bob


async def start_on_bob() -> RunningTask:
    """Has "alice" propose a task to "bob", whose session holds it until `finish` resolves."""
    network = MemoryRelay()
    finish: asyncio.Future[str] = asyncio.get_running_loop().create_future()
    started = asyncio.Event()

    async def hold(task: IncomingTask, agent: Agent) -> str:
        started.set()

        return await finish

    bob = await connect_bob(network, hold)
    alice = await launch("alice", network=network)
    task = await alice.propose("bob", "Translate this", skill="translate")
    await started.wait()

    return RunningTask(network, bob, alice, task, finish)


async def test_draining_waits_for_the_sessions_tasks_which_still_reach_their_requester() -> (
    None
):
    running = await start_on_bob()

    draining = asyncio.create_task(running.bob.drain(deadline=60))
    await sleep(0.01)

    assert not draining.done()

    running.finish.set_result("Bonjour")
    await draining

    assert await read_text(running.task) == "Bonjour"


async def test_draining_still_delivers_what_the_sessions_delegated_tasks_send() -> None:
    running = await start_on_bob()

    await running.alice.drain(deadline=0)
    running.finish.set_result("Bonjour")

    assert await read_text(running.task) == "Bonjour"


async def test_drain_asks_the_relay_to_drain_the_session() -> None:
    relay = ManualRelay()
    bob = await launch("bob", network=relay)

    await bob.drain(deadline=0)

    assert relay.sent == [DrainDraft.model_construct(id=ANY)]
