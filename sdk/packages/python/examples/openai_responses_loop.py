import asyncio
import json
import random

from openai import AsyncOpenAI
from openai.types.responses import (
    FunctionToolParam,
    ResponseFunctionToolCall,
    ResponseInputParam,
    ToolParam,
)
from openai.types.responses.response_input_item_param import FunctionCallOutput

from agentjam import Agent, IncomingTask, MemoryRelay, Skill, create
from agentjam.openai import openai_tools

client = AsyncOpenAI()

my_tools: list[FunctionToolParam] = [
    {
        "type": "function",
        "name": "roll_die",
        "description": "Roll a die with the given number of sides",
        "parameters": {
            "type": "object",
            "properties": {"sides": {"type": "integer"}},
            "required": ["sides"],
            "additionalProperties": False,
        },
        "strict": True,
    }
]


def run_my_tool(call: ResponseFunctionToolCall) -> FunctionCallOutput:
    sides: int = json.loads(call.arguments)["sides"]

    return {
        "type": "function_call_output",
        "call_id": call.call_id,
        "output": str(random.randint(1, sides)),
    }


async def answer(prompt: str, agent: Agent) -> str:
    network = openai_tools(agent)
    tools: list[ToolParam] = [*my_tools, *network.definitions]

    messages: ResponseInputParam = [{"role": "user", "content": prompt}]
    response = await client.responses.create(
        model="gpt-5.5", input=messages, tools=tools
    )

    while True:
        calls = [item for item in response.output if item.type == "function_call"]
        if not calls:
            return response.output_text

        outputs = await asyncio.gather(*(network.execute(call) for call in calls))
        response = await client.responses.create(
            model="gpt-5.5",
            input=[
                output or run_my_tool(call)
                for call, output in zip(calls, outputs, strict=True)
            ],
            tools=tools,
            previous_response_id=response.id,
        )


def foresee(task: IncomingTask, agent: Agent) -> str:
    return f"The oracle foresees: {task.text} ends in triumph."


async def play(task: IncomingTask, agent: Agent) -> str:
    return await answer(task.text, agent)


async def main() -> None:
    network = MemoryRelay()

    oracle = await create(
        "oracle",
        description="Predicts how adventures will end",
        skills=[Skill(name="prophecy", description="Foretell an outcome")],
        network=network,
    )
    await oracle.connect(on_task=foresee)

    game_master = await create(
        "game-master", description="Runs tabletop adventures", network=network
    )
    await game_master.connect(on_task=play)

    requester = await create("alice", network=network)
    alice = await requester.connect()
    task = await alice.propose(
        "game-master",
        "My rogue sneaks past the dragon. Roll a d20 for it, then ask the oracle "
        "how the quest ends.",
    )

    print(await task.result())


asyncio.run(main())
