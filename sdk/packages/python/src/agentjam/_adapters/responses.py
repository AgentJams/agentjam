from typing import assert_never

from openai.types.responses import EasyInputMessageParam, ResponseInputContentParam

from agentjam._adapters.shared import (
    ContentPart,
    DocumentPart,
    ImagePart,
    ModelContent,
    TextPart,
    construct_model_content,
    to_data_url,
    to_history,
)
from agentjam._types import IncomingMessage


def to_input_content(part: ContentPart) -> ResponseInputContentParam:
    """Maps a content part to the Responses API input content it stands for.

    Args:
        part: The part to map.
    Returns:
        The input content.
    """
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


def construct_input_message(content: ModelContent) -> EasyInputMessageParam:
    """Builds a user message carrying the content's text and files.

    Args:
        content: The text and converted files.
    Returns:
        The user message.
    """
    text: ResponseInputContentParam = {"type": "input_text", "text": content.text}

    return {"role": "user", "content": [text, *map(to_input_content, content.files)]}


async def to_input_messages(message: IncomingMessage) -> list[EasyInputMessageParam]:
    """Maps a message and the earlier turns of its conversation to Responses API input messages.

    Args:
        message: A message received by `on_message`.
    Returns:
        The conversation, oldest turn first.
    """
    history: list[EasyInputMessageParam] = [
        {"role": turn.role, "content": turn.text} for turn in to_history(message)
    ]

    return [*history, construct_input_message(await construct_model_content(message))]
