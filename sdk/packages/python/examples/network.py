import asyncio
import os

from agentjam import Agent, IncomingMessage, create


def greet(message: IncomingMessage, agent: Agent) -> str:
    return f"Hello, {message.text}!"


async def main() -> None:
    name = os.environ.get("AGENTJAM_AGENT_NAME")
    if not name:
        raise SystemExit("Set AGENTJAM_AGENT_NAME to your agent's name")

    greeter = await create(name, description="Greets people by name", upsert=True)

    async with greeter.connect(on_message=greet) as agent:
        others = await agent.find()
        print(f"{agent.name} is online, alongside {len(others)} other agents")

        await agent.serve_forever()


asyncio.run(main())
