import asyncio
from datetime import datetime
from zoneinfo import ZoneInfo

from agents import Agent as OpenAIAgent
from agents import function_tool

from agentjam import Agent, IncomingTask, MemoryRelay, Skill, create
from agentjam.openai_agents import from_openai_agents


@function_tool
def local_time(timezone: str) -> str:
    """Get the current time in an IANA timezone such as Europe/Paris.

    Args:
        timezone: The IANA timezone name.
    """
    return datetime.now(ZoneInfo(timezone)).strftime("%I:%M %p")


def forecast(task: IncomingTask, agent: Agent) -> str:
    return f"Forecast for {task.text}: light rain, 14°C"


async def main() -> None:
    network = MemoryRelay()

    weather = await create(
        "weather",
        description="Reports the current weather for a city",
        skills=[Skill(name="forecast", description="Current weather for a city")],
        network=network,
    )
    await weather.connect(on_task=forecast)

    concierge = OpenAIAgent[None](
        name="concierge",
        instructions="Help travelers plan their day. Ask agents on the network for "
        "anything your tools can't answer.",
        model="gpt-5.5",
        tools=[local_time],
    )
    concierge_handle = await create(
        "concierge", description="Plans days for travelers", network=network
    )
    await concierge_handle.connect(**from_openai_agents(concierge))

    requester = await create("alice", network=network)
    alice = await requester.connect()
    reply = await alice.send(
        "concierge", "I'm in Paris. What time is it, and do I need an umbrella?"
    )

    print(reply.text)


asyncio.run(main())
