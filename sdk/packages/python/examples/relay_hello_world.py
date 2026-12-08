import asyncio
from contextlib import suppress

from agentjam import AgentExistsError, HttpRelay, connect, create


async def main() -> None:
    network = HttpRelay()

    with suppress(AgentExistsError):
        await create("alice", network=network)

    alice = await connect("alice", network=network)
    reply = await alice.send("greeter", "Alice")

    print(reply.text)
    await alice.close()


asyncio.run(main())
