"""Network tools for a hand-written loop over OpenAI's Responses API, through the `openai` package.

Requires the `openai` extra: `pip install "agentjam[openai]"`.
"""

import json
from collections.abc import Sequence
from typing import assert_never

from openai.types.responses import (
    EasyInputMessageParam,
    FunctionToolParam,
    ResponseFunctionCallOutputItemParam,
    ResponseFunctionToolCall,
)
from openai.types.responses.response_input_item_param import FunctionCallOutput

from agentjam._adapters.responses import to_input_messages
from agentjam._adapters.shared import (
    ContentPart,
    DocumentPart,
    ImagePart,
    ModelContent,
    TextPart,
    execute_tool,
    get_network_tools,
    to_data_url,
)
from agentjam._agent import Agent
from agentjam._tools.shared import NetworkTool, ToolName
from agentjam._types import IncomingMessage

__all__ = ["OpenAITools", "openai_tools", "to_responses_input"]


class OpenAITools:
    """The network tools as Responses API function definitions, plus a dispatcher for the model's calls to them."""

    definitions: list[FunctionToolParam]
    """The function definitions to send alongside your own."""

    def __init__(self, tools: Sequence[NetworkTool]) -> None:
        self.definitions = [
            {
                "type": "function",
                "name": tool.name,
                "description": tool.description,
                "parameters": tool.input_schema,
                "strict": True,
            }
            for tool in tools
        ]
        self._tools = {tool.name: tool for tool in tools}

    async def execute(
        self, call: ResponseFunctionToolCall
    ) -> FunctionCallOutput | None:
        """Runs a call to a network tool.

        Args:
            call: The model's function call output item.
        Returns:
            The tool's output item, or None if the call is for one of your tools.
        """
        tool = self._tools.get(call.name)
        if tool is None:
            return None

        output = await execute_tool(tool, _parse_arguments(call.arguments))

        return {
            "type": "function_call_output",
            "call_id": call.call_id,
            "output": _to_output(output),
        }


def _to_output_content(part: ContentPart) -> ResponseFunctionCallOutputItemParam:
    match part:
        case TextPart(text=text):
            return {"type": "input_text", "text": text}

        case ImagePart():
            return {
                "type": "input_image",
                "detail": "auto",
                "image_url": to_data_url(part),
            }

        case DocumentPart(name=name):
            return {
                "type": "input_file",
                "filename": name,
                "file_data": to_data_url(part),
            }

        case _:
            assert_never(part)


def _to_output(content: ModelContent) -> list[ResponseFunctionCallOutputItemParam]:
    text: ResponseFunctionCallOutputItemParam = {
        "type": "input_text",
        "text": content.text,
    }

    return [text, *map(_to_output_content, content.files)]


def _parse_arguments(text: str) -> object:
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return None


def openai_tools(agent: Agent, pick: Sequence[ToolName] | None = None) -> OpenAITools:
    """Exposes the agent's network tools to a hand-written Responses API loop.

    Args:
        agent: The connected agent whose network tools to expose.
        pick: The network tools to expose. Defaults to every tool `connect()` enabled.
    Returns:
        The function definitions to send, and a dispatcher for the model's calls.
    Raises:
        AgentJamError: If `pick` names a tool `connect()` didn't enable.
    """
    return OpenAITools(get_network_tools(agent, pick))


async def to_responses_input(message: IncomingMessage) -> list[EasyInputMessageParam]:
    """Maps a message and the earlier turns of its conversation to Responses API input messages.

    The message's own files become image, file and text content, while earlier turns are text only.

    Args:
        message: A message received by `on_message`.
    Returns:
        The conversation, oldest turn first.
    """
    return await to_input_messages(message)
