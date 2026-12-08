"""Runs agents on Anthropic's Messages API, through the `anthropic` package.

Requires the `anthropic` extra: `pip install "agentjam[anthropic]"`.
"""

import json
from collections.abc import AsyncIterator, Callable, Mapping, Sequence
from typing import Any, Literal, Required, TypeAlias, TypedDict, Unpack, assert_never

from anthropic import AsyncAnthropic
from anthropic.lib.tools import (
    BetaAsyncBuiltinFunctionTool,
    BetaAsyncFunctionTool,
    BetaAsyncRunnableToolset,
    BetaFunctionToolResultType,
)
from anthropic.types import ModelParam, ToolParam, ToolResultBlockParam, ToolUseBlock
from anthropic.types.anthropic_beta_param import AnthropicBetaParam
from anthropic.types.beta import (
    BetaCacheControlEphemeralParam,
    BetaContentBlockParam,
    BetaContextManagementConfigParam,
    BetaImageBlockParam,
    BetaMessage,
    BetaMessageParam,
    BetaMetadataParam,
    BetaOutputConfigParam,
    BetaRequestDocumentBlockParam,
    BetaRequestMCPServerURLDefinitionParam,
    BetaTextBlockParam,
    BetaThinkingConfigParam,
    BetaToolChoiceParam,
    BetaToolUnionParam,
    BetaToolUseBlock,
    BetaUserMessageParam,
)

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
from agentjam._errors import AgentJamError
from agentjam._screening import Judge, ScreenRequest
from agentjam._tasks.incoming import IncomingTask
from agentjam._tools.shared import NetworkTool, ToolName
from agentjam._types import IncomingMessage, TaskInbox

__all__ = [
    "AdapterScreenSettings",
    "AnthropicParams",
    "AnthropicTool",
    "AnthropicTools",
    "anthropic_runnable_tools",
    "anthropic_tools",
    "from_anthropic",
    "to_anthropic_messages",
]

AnthropicTool: TypeAlias = (
    BetaAsyncFunctionTool[Any]
    | BetaAsyncBuiltinFunctionTool
    | BetaAsyncRunnableToolset
    | BetaToolUnionParam
)
"""A tool `client.beta.messages.tool_runner()` takes: a runnable tool or toolset, or a tool definition it doesn't run."""

ContentBlock: TypeAlias = (
    BetaTextBlockParam | BetaImageBlockParam | BetaRequestDocumentBlockParam
)

FIT_TOOL = "record_fit"

SCREEN_TOKENS = 1024


class AnthropicParams(TypedDict, total=False):
    """The `client.beta.messages.tool_runner()` params `from_anthropic()` passes on, as the tool runner documents them."""

    model: Required[ModelParam]
    """The model to run, which also screens proposals unless the screen names another."""
    max_tokens: Required[int]
    """The most tokens each of the model's turns may take."""
    system: str | Sequence[BetaTextBlockParam]
    """The system prompt, which screening also follows."""
    thinking: BetaThinkingConfigParam
    tool_choice: BetaToolChoiceParam
    output_config: BetaOutputConfigParam
    stop_sequences: list[str]
    metadata: BetaMetadataParam
    service_tier: Literal["auto", "standard_only"]
    speed: Literal["standard", "fast"] | None
    cache_control: BetaCacheControlEphemeralParam | None
    context_management: BetaContextManagementConfigParam | None
    mcp_servers: Sequence[BetaRequestMCPServerURLDefinitionParam]
    inference_geo: str | None
    betas: list[AnthropicBetaParam]
    thread: Literal[False] | None
    """False to send the full history every turn, rather than only new messages over a thread."""
    max_iterations: int
    extra_headers: Mapping[str, str]
    extra_body: object
    timeout: float | None


class AnthropicTools:
    """The network tools as Messages API tool definitions, plus a dispatcher for the model's calls to them."""

    definitions: list[ToolParam]
    """The tool definitions to send alongside your own."""

    def __init__(self, tools: Sequence[NetworkTool]) -> None:
        self.definitions = [
            {
                "name": tool.name,
                "description": tool.description,
                "input_schema": tool.input_schema,
            }
            for tool in tools
        ]
        self._tools = {tool.name: tool for tool in tools}

    async def execute(
        self, tool_use: ToolUseBlock | BetaToolUseBlock
    ) -> ToolResultBlockParam | None:
        """Runs a call to a network tool.

        Args:
            tool_use: The model's `tool_use` block.
        Returns:
            The tool's result block, or None if the call is for one of your tools.
        """
        tool = self._tools.get(tool_use.name)
        if tool is None:
            return None

        output = await execute_tool(tool, tool_use.input)

        return {
            "type": "tool_result",
            "tool_use_id": tool_use.id,
            "content": _to_content(output),
        }


class _RunnableTool(BetaAsyncBuiltinFunctionTool):
    def __init__(self, tool: NetworkTool) -> None:
        self._tool = tool

    def to_dict(self) -> BetaToolUnionParam:
        return {
            "name": self._tool.name,
            "description": self._tool.description,
            "input_schema": self._tool.input_schema,
        }

    async def call(self, input: object) -> BetaFunctionToolResultType:
        return _to_content(await execute_tool(self._tool, input))


def _to_content_block(part: ContentPart) -> ContentBlock:
    match part:
        case TextPart(text=text):
            return {"type": "text", "text": text}

        case ImagePart(mime_type=mime_type, data=data):
            return {
                "type": "image",
                "source": {"type": "base64", "media_type": mime_type, "data": data},
            }

        case DocumentPart(name=name, mime_type=mime_type, data=data):
            return {
                "type": "document",
                "title": name,
                "source": {"type": "base64", "media_type": mime_type, "data": data},
            }

        case _:
            assert_never(part)


def _to_content(content: ModelContent) -> list[ContentBlock]:
    text: ContentBlock = {"type": "text", "text": content.text}

    return [text, *map(_to_content_block, content.files)]


def _to_user_message(content: ModelContent) -> BetaMessageParam:
    return {"role": "user", "content": _to_content(content)}


def anthropic_tools(
    agent: Agent, pick: Sequence[ToolName] | None = None
) -> AnthropicTools:
    """Exposes the agent's network tools to a hand-written `messages.create()` loop.

    Args:
        agent: The connected agent whose network tools to expose.
        pick: The network tools to expose. Defaults to every tool `connect()` enabled.
    Returns:
        The tool definitions to send, and a dispatcher for the model's calls.
    Raises:
        AgentJamError: If `pick` names a tool `connect()` didn't enable.
    """
    return AnthropicTools(get_network_tools(agent, pick))


def anthropic_runnable_tools(
    agent: Agent, pick: Sequence[ToolName] | None = None
) -> list[BetaAsyncBuiltinFunctionTool]:
    """Converts the agent's network tools into runnable tools for Anthropic's beta tool runner.

    Args:
        agent: The connected agent whose network tools to convert.
        pick: The network tools to convert. Defaults to every tool `connect()` enabled.
    Returns:
        The network tools, to add next to your own.
    Raises:
        AgentJamError: If `pick` names a tool `connect()` didn't enable.
    """
    return [_RunnableTool(tool) for tool in get_network_tools(agent, pick)]


async def to_anthropic_messages(message: IncomingMessage) -> list[BetaMessageParam]:
    """Maps a message and the earlier turns of its conversation to Anthropic message params.

    The message's own files become image, document and text blocks, while earlier turns are text only.

    Args:
        message: A message received by `on_message`.
    Returns:
        The conversation, oldest turn first.
    """
    history = [_to_turn_message(turn) for turn in to_history(message)]

    return [*history, _to_user_message(await construct_model_content(message))]


def _to_turn_message(turn: Turn) -> BetaMessageParam:
    match turn.role:
        case "user":
            return {"role": "user", "content": turn.text}

        case "assistant":
            return {"role": "assistant", "content": turn.text}

        case _:
            assert_never(turn.role)


def _get_text(message: BetaMessage) -> str:
    return "".join(block.text for block in message.content if block.type == "text")


def _list_blocks(message: BetaUserMessageParam | None) -> list[BetaContentBlockParam]:
    if message is None:
        return []

    content = message["content"]

    return (
        [{"type": "text", "text": content}]
        if isinstance(content, str)
        else list(content)
    )


async def _take_steering(inbox: TaskInbox) -> list[ContentBlock]:
    contents = [await construct_model_content(message) for message in inbox.take()]

    return [block for content in contents for block in _to_content(content)]


async def _report_tool_results(
    results: BetaUserMessageParam | None, calls: dict[str, str]
) -> None:
    """Settles the updates of a turn's tool calls, named by their ids, with the results the runner gave the model."""
    for block in _list_blocks(results):
        match block:
            case {"type": "tool_result", "tool_use_id": str(id), **rest} if id in calls:
                failed = rest.get("is_error") is True
                await report_tool_outcome(id, calls[id], failed=failed)


async def _answer_text(
    client: AsyncAnthropic,
    params: AnthropicParams,
    tools: list[AnthropicTool],
    messages: list[BetaMessageParam],
    inbox: TaskInbox,
) -> AsyncIterator[str]:
    while True:
        runner = client.beta.messages.tool_runner(
            **params, tools=tools, messages=messages, stream=True
        )
        steering: list[ContentBlock] = []

        try:
            async for turn in runner:
                calls: dict[str, str] = {}
                async for event in turn:
                    if (
                        event.type == "content_block_delta"
                        and event.delta.type == "text_delta"
                    ):
                        yield event.delta.text
                    elif (
                        event.type == "content_block_start"
                        and event.content_block.type == "tool_use"
                    ):
                        block = event.content_block
                        calls[block.id] = block.name
                        await report_tool_call(block.id, block.name)

                reply = await turn.get_final_message()
                results = (
                    await runner.generate_tool_call_response()
                    if reply.stop_reason == "tool_use"
                    else None
                )
                await _report_tool_results(results, calls)
                steering = await _take_steering(inbox)
                blocks = [*_list_blocks(results), *steering]
                messages = [*messages, reply.to_param()]
                if blocks:
                    messages.append({"role": "user", "content": blocks})

                if steering:
                    break
        finally:
            await runner.close()

        if not steering:
            return


def _get_system_text(system: str | Sequence[BetaTextBlockParam] | None) -> str | None:
    if system is None or isinstance(system, str):
        return system

    return "\n\n".join(block["text"] for block in system)


def _get_tool_name(tool: AnthropicTool) -> str | None:
    if isinstance(tool, BetaAsyncRunnableToolset):
        return None

    if isinstance(tool, BetaAsyncFunctionTool | BetaAsyncBuiltinFunctionTool):
        return tool.name

    name = tool.get("name")

    return name if isinstance(name, str) else None


def _construct_judge(client: AsyncAnthropic) -> Callable[[ModelParam], Judge]:
    def judge_with(model: ModelParam) -> Judge:
        async def judge(request: ScreenRequest) -> str:
            reply = await client.messages.create(
                model=model,
                max_tokens=SCREEN_TOKENS,
                system=request.system,
                messages=[{"role": "user", "content": request.prompt}],
                tools=[
                    {
                        "name": FIT_TOOL,
                        "description": "Records how fully the agent can do the proposal",
                        "input_schema": {**request.schema},
                    }
                ],
                tool_choice={"type": "tool", "name": FIT_TOOL},
            )
            recorded = next(
                (block for block in reply.content if block.type == "tool_use"), None
            )
            if recorded is None:
                raise AgentJamError("The model recorded no fit")

            return json.dumps(recorded.input)

        return judge

    return judge_with


def from_anthropic(
    client: AsyncAnthropic,
    *,
    tools: Sequence[AnthropicTool] = (),
    screen: AdapterScreen[ModelParam] | None = None,
    **params: Unpack[AnthropicParams],
) -> AdapterHandlers:
    """Runs incoming messages and tasks through Anthropic's tool runner, adding the network tools to your own.

    Task output streams back as a text artifact, and the requester's steering messages reach Claude once its
    current turn ends, after the turn's tool results.

    Args:
        client: The Anthropic client to run the model with.
        tools: Your own tools, which run alongside the network tools.
        screen: Screens each proposal with the model, or a cheaper one, before accepting it. Defaults to off.
        **params: The tool runner params, such as `model`, `max_tokens` and `system`.
    Returns:
        Handlers to spread into `connect()`.
    """

    def construct_tools(agent: Agent) -> list[AnthropicTool]:
        return [*tools, *anthropic_runnable_tools(agent)]

    async def answer_message(message: IncomingMessage, agent: Agent) -> str:
        runner = client.beta.messages.tool_runner(
            **params,
            tools=construct_tools(agent),
            messages=await to_anthropic_messages(message),
        )

        return _get_text(await runner.until_done())

    async def perform_task(task: IncomingTask, agent: Agent) -> LabeledContent:
        inbox = task.open_inbox()
        content = await construct_task_content(task)
        messages = [_to_user_message(content)]

        return artifact(
            _answer_text(client, params, construct_tools(agent), messages, inbox)
        )

    return AdapterHandlers(
        tool_names=[
            name for tool in tools if (name := _get_tool_name(tool)) is not None
        ],
        screen=construct_adapter_screen(
            screen,
            model=params["model"],
            instructions=_get_system_text(params.get("system")),
            judge_with=_construct_judge(client),
        ),
        on_message=answer_message,
        on_task=perform_task,
    )
