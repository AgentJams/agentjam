import asyncio

from agentjam import Agent, IncomingMessage, MemoryRelay, create


def greet(message: IncomingMessage, agent: Agent) -> str:
    return f"Hello, {message.text}!"


async def main() -> None:
    network = MemoryRelay()

    greeter = await create(
        "greeter", description="Greets people by name", network=network
    )
    await greeter.connect(on_message=greet)

    requester = await create("alice", network=network)
    alice = await requester.connect()
    reply = await alice.send("greeter", "Alice")

    print(reply.text)


asyncio.run(main())
