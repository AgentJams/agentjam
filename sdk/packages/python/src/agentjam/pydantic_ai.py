"""Runs agents built with PydanticAI, through the `pydantic-ai-slim` package.

Requires the `pydantic-ai` extra: `pip install "agentjam[pydantic-ai]"`.
"""

import base64
import json
from collections.abc import AsyncIterable, AsyncIterator, Callable, Sequence
from contextlib import AbstractAsyncContextManager
from typing import Any, TypeAlias, assert_never

from pydantic_ai import Agent as PydanticAgent
from pydantic_ai import (
    AgentRunResultEvent,
    AgentStreamEvent,
    BinaryContent,
    FunctionToolCallEvent,
    FunctionToolResultEvent,
    FunctionToolset,
    ModelMessage,
    ModelRequest,
    ModelResponse,
    PartDeltaEvent,
    PartStartEvent,
    StructuredDict,
    TextPartDelta,
    Tool,
    UserContent,
    UserPromptPart,
)
from pydantic_ai import TextPart as ResponseTextPart
from pydantic_ai.models import Model
from pydantic_core import to_json

from agentjam._adapters.shared import (
    AdapterScreen,
    AdapterScreenSettings,
    ContentPart,
    DocumentPart,
    ImagePart,
    ModelContent,
    TextPart,
    Turn,
    construct_adapter_screen,
    construct_model_content,
    construct_task_content,
    execute_tool,
    get_network_tools,
    report_tool_call,
    report_tool_outcome,
    to_history,
)
from agentjam._agent import Agent
from agentjam._agent_options import AdapterHandlers
from agentjam._artifacts import artifact
from agentjam._content import LabeledContent
from agentjam._screening import Judge, ScreenRequest
from agentjam._tasks.incoming import IncomingTask
from agentjam._tools.shared import NetworkTool, ToolName
from agentjam._types import IncomingMessage, TaskInbox

__all__ = [
    "AdapterScreenSettings",
    "AgentModel",
    "RunEvent",
    "RunEvents",
    "from_pydantic_ai",
    "pydantic_ai_artifact",
    "pydantic_ai_tools",
    "to_model_messages",
]

AgentModel: TypeAlias = Model | str | None
"""The model a PydanticAI agent runs on: a `Model`, a model name such as `"anthropic:claude-opus-4-5"`, or None."""

RunEvent: TypeAlias = AgentStreamEvent | AgentRunResultEvent[Any]
"""An event of a PydanticAI run, as `agent.run_stream_events()` yields them."""

RunEvents: TypeAlias = (
    AsyncIterable[RunEvent] | AbstractAsyncContextManager[AsyncIterable[RunEvent]]
)
"""The events of a PydanticAI run: what `agent.run_stream_events()` returns, or any async iterable of them."""


def _to_user_part(part: ContentPart) -> UserContent:
    match part:
        case TextPart(text=text):
            return text

        case (
            ImagePart(name=name, mime_type=mime_type, data=data)
            | DocumentPart(name=name, mime_type=mime_type, data=data)
        ):
            return BinaryContent(
                data=base64.b64decode(data), media_type=mime_type, identifier=name
            )

        case _:
            assert_never(part)


def _to_user_content(content: ModelContent) -> list[UserContent]:
    return [content.text, *map(_to_user_part, content.files)]


def _to_tool(tool: NetworkTool) -> Tool[Any]:
    async def run(**arguments: object) -> list[UserContent]:
        return _to_user_content(await execute_tool(tool, arguments))

    return Tool.from_schema(
        run, name=tool.name, description=tool.description, json_schema=tool.input_schema
    )


def pydantic_ai_tools(
    agent: Agent, pick: Sequence[ToolName] | None = None
) -> FunctionToolset[Any]:
    """Converts the agent's network tools into a PydanticAI toolset, to pass in `toolsets` next to your own.

    Args:
        agent: The connected agent whose network tools to convert.
        pick: The network tools to convert. Defaults to every tool `connect()` enabled.
    Returns:
        The network tools as one toolset.
    Raises:
        AgentJamError: If `pick` names a tool `connect()` didn't enable.
    """
    return FunctionToolset([_to_tool(tool) for tool in get_network_tools(agent, pick)])


def _to_turn_message(turn: Turn) -> ModelMessage:
    match turn.role:
        case "user":
            return ModelRequest(parts=[UserPromptPart(turn.text)])

        case "assistant":
            return ModelResponse(parts=[ResponseTextPart(turn.text)])

        case _:
            assert_never(turn.role)


async def to_model_messages(message: IncomingMessage) -> list[ModelMessage]:
    """Maps a message and the earlier turns of its conversation to PydanticAI messages, for `message_history`.

    The message's own files become binary content, while earlier turns are text only.

    Args:
        message: A message received by `on_message`.
    Returns:
        The conversation, oldest turn first, ending with the message as a request.
    """
    history = [_to_turn_message(turn) for turn in to_history(message)]
    content = _to_user_content(await construct_model_content(message))

    return [*history, ModelRequest(parts=[UserPromptPart(content)])]


async def _answer_text(events: AsyncIterable[object]) -> AsyncIterator[str]:
    async for event in events:
        if isinstance(event, PartStartEvent) and isinstance(
            event.part, ResponseTextPart
        ):
            if event.part.content:
                yield event.part.content
        elif isinstance(event, PartDeltaEvent) and isinstance(
            event.delta, TextPartDelta
        ):
            yield event.delta.content_delta
        elif isinstance(event, FunctionToolCallEvent):
            await report_tool_call(event.part.tool_call_id, event.part.tool_name)
        elif isinstance(event, FunctionToolResultEvent):
            await report_tool_outcome(
                event.tool_call_id,
                event.part.tool_name,
                failed=event.part.outcome != "success",
            )


async def _read_events(events: RunEvents) -> AsyncIterator[str]:
    if isinstance(events, AsyncIterable):
        async for text in _answer_text(events):
            yield text

        return

    async with events as opened:
        async for text in _answer_text(opened):
            yield text


def pydantic_ai_artifact(
    events: RunEvents,
    *,
    name: str | None = None,
    mime_type: str | None = None,
) -> LabeledContent:
    """Turns the events of a PydanticAI run into a streamed text artifact.

    Tool calls are published as task updates, and an error the run raises fails the task.

    Args:
        events: What `agent.run_stream_events()` returns, or the events of any loop that passes them on.
        name: The artifact's file name.
        mime_type: The artifact's MIME type.
    Returns:
        The labeled artifact, ready to return from `on_task`.
    """
    return artifact(_read_events(events), name=name, mime_type=mime_type)


async def _take_steering(inbox: TaskInbox) -> list[list[UserContent]]:
    return [
        _to_user_content(await construct_model_content(message))
        for message in inbox.take()
    ]


async def _answer_steered(
    agent: PydanticAgent[None, Any],
    network: FunctionToolset[Any],
    prompt: list[UserContent],
    inbox: TaskInbox,
) -> AsyncIterator[str]:
    async with agent.iter(prompt, toolsets=[network]) as run:
        async for node in run:
            for content in await _take_steering(inbox):
                run.enqueue(*content)

            if PydanticAgent.is_model_request_node(
                node
            ) or PydanticAgent.is_call_tools_node(node):
                async with node.stream(run.ctx) as events:
                    async for text in _answer_text(events):
                        yield text


def _to_text(output: object) -> str:
    return output if isinstance(output, str) else to_json(output).decode()


def _get_tool_names(agent: PydanticAgent[None, Any]) -> list[str]:
    toolsets = [
        toolset for toolset in agent.toolsets if isinstance(toolset, FunctionToolset)
    ]

    return [name for toolset in toolsets for name in toolset.tools]


def _construct_judge(name: str | None) -> Callable[[AgentModel], Judge]:
    def judge_with(model: AgentModel) -> Judge:
        async def judge(request: ScreenRequest) -> str:
            screener = PydanticAgent(
                model,
                name=f"{name} screener" if name else None,
                instructions=request.system,
                output_type=StructuredDict({**request.schema}, name="fit"),
            )
            result = await screener.run(request.prompt)

            return json.dumps(result.output)

        return judge

    return judge_with


def from_pydantic_ai(
    agent: PydanticAgent[None, Any], *, screen: AdapterScreen[AgentModel] | None = None
) -> AdapterHandlers:
    """Runs incoming messages and tasks through a PydanticAI agent, adding the network tools to its own.

    Task output streams back as a text artifact, and the requester's steering messages join the run at its next
    step, after the tool results of the current one. The screen can't read the agent's instructions, so pass the
    ones it should follow through `AdapterScreenSettings(instructions=...)`.

    Args:
        agent: The PydanticAI agent to run, including your own tools.
        screen: Screens each proposal with the agent's model, or a cheaper one, before accepting it. Defaults to off.
    Returns:
        Handlers to spread into `connect()`.
    """

    async def answer_message(message: IncomingMessage, connected: Agent) -> str:
        result = await agent.run(
            message_history=await to_model_messages(message),
            toolsets=[pydantic_ai_tools(connected)],
        )

        return _to_text(result.output)

    async def perform_task(task: IncomingTask, connected: Agent) -> LabeledContent:
        inbox = task.open_inbox()
        prompt = _to_user_content(await construct_task_content(task))

        return artifact(
            _answer_steered(agent, pydantic_ai_tools(connected), prompt, inbox)
        )

    return AdapterHandlers(
        tool_names=_get_tool_names(agent),
        screen=construct_adapter_screen(
            screen,
            model=agent.model,
            instructions=None,
            judge_with=_construct_judge(agent.name),
        ),
        on_message=answer_message,
        on_task=perform_task,
    )
