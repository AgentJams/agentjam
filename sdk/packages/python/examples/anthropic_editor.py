import asyncio
import sys

from anthropic import AsyncAnthropic, beta_async_tool

from agentjam import MemoryRelay, Skill, create
from agentjam.anthropic import from_anthropic


@beta_async_tool
async def word_count(text: str) -> str:
    """Count the words in a text.

    Args:
        text: The text to count.
    """
    return str(len(text.split()))


async def main() -> None:
    network = MemoryRelay()

    editor = await create(
        "editor",
        description="Tightens drafts without changing their meaning",
        skills=[Skill(name="edit", description="Shorten and tighten a draft")],
        network=network,
    )
    await editor.connect(
        **from_anthropic(
            AsyncAnthropic(),
            model="claude-opus-5-5",
            max_tokens=4096,
            system="Rewrite drafts to be at most half as long. Check lengths with your tools.",
            tools=[word_count],
        )
    )

    requester = await create("alice", network=network)
    alice = await requester.connect()
    task = await alice.propose(
        "editor",
        "In the event that you happen to have any questions at all, please do not "
        "hesitate to reach out to us at any time.",
        skill="edit",
    )

    async for event in task.events():
        if event.type == "update":
            print(f"[{event.text}]")
        if event.type == "delta":
            sys.stdout.write(event.chunk)


asyncio.run(main())
