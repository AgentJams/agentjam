"""Runs agents built with the OpenAI Agents SDK, through the `openai-agents` package.

Requires the `openai-agents` extra: `pip install "agentjam[openai-agents]"`.
"""

import json
from collections.abc import AsyncIterator, Callable, Sequence
from typing import Any, TypeAlias, TypeVar, assert_never

from agents import Agent as OpenAIAgent
from agents import (
    AgentOutputSchemaBase,
    FunctionTool,
    Model,
    RunItemStreamEvent,
    Runner,
    RunResultStreaming,
    ToolCallItem,
    ToolCallOutputItem,
    ToolOutputFileContent,
    ToolOutputImage,
    ToolOutputText,
    TResponseInputItem,
)
from agents.tool_context import ToolContext
from openai.types.responses import ResponseTextDeltaEvent
from pydantic_core import to_json

from agentjam._adapters.responses import construct_input_message, to_input_messages
from agentjam._adapters.shared import (
    AdapterScreen,
    AdapterScreenSettings,
    ContentPart,
    DocumentPart,
    ImagePart,
    ModelContent,
    TextPart,
    construct_adapter_screen,
    construct_task_content,
    execute_tool,
    get_network_tools,
    report_tool_call,
    report_tool_outcome,
    to_data_url,
)
from agentjam._agent import Agent
from agentjam._agent_options import AdapterHandlers
from agentjam._artifacts import artifact
from agentjam._content import LabeledContent
from agentjam._errors import AgentJamError
from agentjam._screening import FitSchema, Judge, ScreenRequest
from agentjam._tasks.incoming import IncomingTask, current_task
from agentjam._tools.shared import NetworkTool, ToolName
from agentjam._types import IncomingMessage

__all__ = [
    "AdapterScreenSettings",
    "AgentModel",
    "from_openai_agents",
    "openai_agents_tools",
    "to_agent_input",
]

TContext = TypeVar("TContext")

AgentModel: TypeAlias = str | Model | None
"""The model an OpenAI agent runs on: a model name, a `Model`, or None for the run's default."""

ToolOutput: TypeAlias = ToolOutputText | ToolOutputImage | ToolOutputFileContent


class _FitOutput(AgentOutputSchemaBase):
    def __init__(self, schema: FitSchema) -> None:
        self._schema = schema

    def is_plain_text(self) -> bool:
        return False

    def name(self) -> str:
        return "fit"

    def json_schema(self) -> dict[str, Any]:
        return {**self._schema}

    def is_strict_json_schema(self) -> bool:
        return True

    def validate_json(self, json_str: str) -> str:
        return json_str


def _to_output_content(part: ContentPart) -> ToolOutput:
    match part:
        case TextPart(text=text):
            return ToolOutputText(text=text)

        case ImagePart():
            return ToolOutputImage(image_url=to_data_url(part))

        case DocumentPart(name=name):
            return ToolOutputFileContent(file_data=to_data_url(part), filename=name)

        case _:
            assert_never(part)


def _to_output(content: ModelContent) -> list[ToolOutput]:
    return [ToolOutputText(text=content.text), *map(_to_output_content, content.files)]


def _parse_arguments(text: str) -> object:
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return None


def _to_function_tool(tool: NetworkTool) -> FunctionTool:
    async def invoke(context: ToolContext[Any], arguments: str) -> list[ToolOutput]:
        return _to_output(await execute_tool(tool, _parse_arguments(arguments)))

    return FunctionTool(
        name=tool.name,
        description=tool.description,
        params_json_schema=tool.input_schema,
        on_invoke_tool=invoke,
        strict_json_schema=True,
    )


def openai_agents_tools(
    agent: Agent, pick: Sequence[ToolName] | None = None
) -> list[FunctionTool]:
    """Converts the agent's network tools into OpenAI Agents SDK function tools.

    Args:
        agent: The connected agent whose network tools to convert.
        pick: The network tools to convert. Defaults to every tool `connect()` enabled.
    Returns:
        The network tools, to add next to your own.
    Raises:
        AgentJamError: If `pick` names a tool `connect()` didn't enable.
    """
    return [_to_function_tool(tool) for tool in get_network_tools(agent, pick)]


async def to_agent_input(message: IncomingMessage) -> list[TResponseInputItem]:
    """Maps a message and the earlier turns of its conversation to OpenAI Agents SDK input items.

    The message's own files become image, file and text content, while earlier turns are text only.

    Args:
        message: A message received by `on_message`.
    Returns:
        The conversation, oldest turn first.
    """
    return [*await to_input_messages(message)]


def _get_field(item: object, name: str) -> object:
    return item.get(name) if isinstance(item, dict) else getattr(item, name, None)


async def _report_tool_item(item: object, calls: dict[str, str]) -> None:
    """Publishes a tool call, or settles one once it returns, where a hosted tool's call, which has no `call_id`, is reported done."""
    match item:
        case ToolCallItem(tool_name=str(name)):
            call_id = _get_field(item.raw_item, "call_id")
            if not isinstance(call_id, str):
                if (task := current_task()) is not None:
                    await task.update(f"Called {name}")

                return

            calls[call_id] = name
            await report_tool_call(call_id, name)

        case ToolCallOutputItem(call_id=str(call_id)) if call_id in calls:
            failed = _get_field(item.raw_item, "status") == "incomplete"
            await report_tool_outcome(call_id, calls.pop(call_id), failed=failed)


def _assert_finished(interruptions: Sequence[object]) -> None:
    if interruptions:
        raise AgentJamError(
            "The agent paused for tool approval, which AgentJam doesn't support yet"
        )


def _to_text(output: object) -> str:
    return output if isinstance(output, str) else to_json(output).decode()


async def _answer_text(result: RunResultStreaming) -> AsyncIterator[str]:
    calls: dict[str, str] = {}
    async for event in result.stream_events():
        if event.type == "raw_response_event" and isinstance(
            event.data, ResponseTextDeltaEvent
        ):
            yield event.data.delta
        elif isinstance(event, RunItemStreamEvent):
            await _report_tool_item(event.item, calls)

    _assert_finished(result.interruptions)


def _construct_judge(name: str) -> Callable[[AgentModel], Judge]:
    def judge_with(model: AgentModel) -> Judge:
        async def judge(request: ScreenRequest) -> str:
            screener = OpenAIAgent[None](
                name=f"{name} screener",
                instructions=request.system,
                model=model,
                output_type=_FitOutput(request.schema),
            )
            result = await Runner.run(screener, request.prompt)

            return _to_text(result.final_output)

        return judge

    return judge_with


def from_openai_agents(
    base: OpenAIAgent[TContext], *, screen: AdapterScreen[AgentModel] | None = None
) -> AdapterHandlers:
    """Runs incoming messages and tasks through a clone of `base` that also has the network tools.

    Task output streams back as a text artifact. A run can't take input midway, so tasks open no inbox and the
    requester's messages about them go to `on_message`.

    Args:
        base: The OpenAI agent to run, including your own tools.
        screen: Screens each proposal with the agent's model, or a cheaper one, before accepting it. Defaults to off.
    Returns:
        Handlers to spread into `connect()`.
    """

    def build_agent(agent: Agent) -> OpenAIAgent[TContext]:
        return base.clone(tools=[*base.tools, *openai_agents_tools(agent)])

    async def answer_message(message: IncomingMessage, agent: Agent) -> str:
        result = await Runner.run(build_agent(agent), await to_agent_input(message))
        _assert_finished(result.interruptions)

        return _to_text(result.final_output)

    async def perform_task(task: IncomingTask, agent: Agent) -> LabeledContent:
        content = await construct_task_content(task)
        result = Runner.run_streamed(
            build_agent(agent), [construct_input_message(content)]
        )

        return artifact(_answer_text(result))

    return AdapterHandlers(
        tool_names=[tool.name for tool in base.tools],
        screen=construct_adapter_screen(
            screen,
            model=base.model,
            instructions=base.instructions
            if isinstance(base.instructions, str)
            else None,
            judge_with=_construct_judge(base.name),
        ),
        on_message=answer_message,
        on_task=perform_task,
    )
