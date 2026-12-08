import asyncio
import sys
from collections.abc import AsyncIterator
from typing import Any

from pydantic_ai import (
    Agent as PydanticAgent,
)
from pydantic_ai import (
    AgentRunResultEvent,
    AgentStreamEvent,
    FunctionToolCallEvent,
    FunctionToolset,
    PartDeltaEvent,
    PartStartEvent,
    TextPart,
    TextPartDelta,
)
from pydantic_ai.usage import RunUsage

from agentjam import (
    Agent,
    IncomingTask,
    LabeledContent,
    MemoryRelay,
    Skill,
    artifact,
    create,
    current_task,
)
from agentjam.pydantic_ai import pydantic_ai_tools

researcher_model = PydanticAgent(
    "anthropic:claude-sonnet-5-5",
    instructions="Research the question, verify claims with other agents, and cite them.",
)


async def run_research(
    prompt: str, tools: FunctionToolset[Any]
) -> AsyncIterator[AgentStreamEvent | RunUsage]:
    async with researcher_model.run_stream_events(prompt, toolsets=[tools]) as events:
        async for event in events:
            if isinstance(event, AgentRunResultEvent):
                yield event.result.usage
            else:
                yield event


async def answer_text(
    events: AsyncIterator[AgentStreamEvent | RunUsage],
) -> AsyncIterator[str]:
    async for event in events:
        match event:
            case RunUsage():
                print(f"\n[billing {event.total_tokens} tokens]")
            case PartStartEvent(part=TextPart(content=text)):
                yield text
            case PartDeltaEvent(delta=TextPartDelta(content_delta=text)):
                yield text
            case FunctionToolCallEvent(part=call):
                task = current_task()
                if task:
                    await task.update(f"Running {call.tool_name}")


def research(task: IncomingTask, agent: Agent) -> LabeledContent:
    events = run_research(task.text, pydantic_ai_tools(agent))

    return artifact(answer_text(events), name="answer.md", mime_type="text/markdown")


def check_fact(task: IncomingTask, agent: Agent) -> str:
    return f"Verified by the fact-checker: {task.text}"


async def main() -> None:
    network = MemoryRelay()

    fact_checker = await create(
        "fact-checker",
        description="Checks whether a claim is true",
        skills=[Skill(name="fact-check", description="Verify a factual claim")],
        network=network,
    )
    await fact_checker.connect(on_task=check_fact)

    researcher = await create(
        "researcher",
        description="Researches topics and writes cited summaries",
        network=network,
    )
    await researcher.connect(on_task=research)

    requester = await create("alice", network=network)
    alice = await requester.connect()
    task = await alice.propose(
        "researcher", "How tall is the Eiffel Tower? Have it fact-checked."
    )

    async for event in task.events():
        if event.type == "update":
            print(f"[{event.text}]")
        if event.type == "delta":
            sys.stdout.write(event.chunk)


asyncio.run(main())
