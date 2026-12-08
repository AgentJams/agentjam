import asyncio
import base64
import inspect
import json
import logging
from collections.abc import Awaitable, Coroutine
from dataclasses import fields, is_dataclass
from datetime import UTC, datetime
from typing import Any, TypeVar
from uuid import uuid4

from pydantic import BaseModel
from pydantic.alias_generators import to_camel
from pydantic_core import to_jsonable_python

T = TypeVar("T")

logger = logging.getLogger("agentjam")

background: set[asyncio.Task[Any]] = set()


async def resolve_value(value: T | Awaitable[T]) -> T:
    if inspect.isawaitable(value):
        return await value

    return value


def spawn(work: Coroutine[Any, Any, T]) -> asyncio.Task[T]:
    """Runs `work` in the background, holding a reference so the task isn't garbage collected mid-flight."""
    task = asyncio.create_task(work)
    background.add(task)
    task.add_done_callback(background.discard)

    return task


def format_time(value: datetime) -> str:
    return (
        value.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    )


def create_id() -> str:
    return str(uuid4())


def encode_json(value: Any) -> str:
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def encode_base64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def decode_base64url(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def omit_none(data: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in data.items() if value is not None}


def to_json_data(value: object) -> Any:
    """Converts models, dataclasses and dates into JSON-ready data under camelCase names, leaving out unset fields."""
    match value:
        case BaseModel():
            return value.model_dump(mode="json", by_alias=True, exclude_none=True)

        case list() | tuple():
            return [to_json_data(item) for item in value]

        case dict():
            return {key: to_json_data(item) for key, item in value.items()}

        case _ if is_dataclass(value) and not isinstance(value, type):
            return {
                to_camel(member.name): to_json_data(item)
                for member in fields(value)
                if (item := getattr(value, member.name)) is not None
                and not callable(item)
            }

        case _:
            return to_jsonable_python(value)


def encode_data(value: object) -> str:
    """Encodes `value` as JSON that can't close the prompt section it's embedded in."""
    return encode_json(to_json_data(value)).replace("<", "\\u003c")
