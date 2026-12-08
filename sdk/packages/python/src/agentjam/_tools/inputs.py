import json
import math
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Literal, TypeAlias, TypeVar

from agentjam._errors import AgentJamError
from agentjam._types import Delegate, JsonObject, JsonSchema

ChoiceT = TypeVar("ChoiceT", bound=str)

FieldType = Literal["string", "integer", "number", "boolean", "array", "object"]

ToolArguments: TypeAlias = Mapping[str, object]


@dataclass(frozen=True)
class TypedField:
    type: FieldType
    description: str
    values: Sequence[str] | None = None
    """The strings a string or array field allows."""
    fields: "Mapping[str, Field] | None" = None
    """The fields of an object field, or makes an array field a list of objects that each have them."""
    optional: "Mapping[str, Field] | None" = None
    """The fields an object, or each object of such a list, may leave null."""


Field: TypeAlias = str | TypedField
"""A tool argument: a string described by the text, or a typed field."""


def construct_items(typed: TypedField) -> JsonSchema:
    if typed.fields is not None:
        return construct_object_schema(typed.fields, typed.optional)

    if typed.values is None:
        return {"type": "string"}

    return {"type": "string", "enum": list(typed.values)}


def construct_property(spec: Field, nullable: bool) -> JsonSchema:
    typed = spec if isinstance(spec, TypedField) else TypedField("string", spec)
    schema: JsonSchema = {
        "type": [typed.type, "null"] if nullable else typed.type,
        "description": typed.description,
    }

    if typed.type == "array":
        return {**schema, "items": construct_items(typed)}

    if typed.type == "object":
        nested = construct_object_schema(typed.fields or {}, typed.optional)

        return {**nested, "type": schema["type"], "description": typed.description}

    if typed.values is None:
        return schema

    choices: list[str | None] = [*typed.values]

    return {**schema, "enum": [*choices, None] if nullable else choices}


def construct_object_schema(
    required: Mapping[str, Field], optional: Mapping[str, Field] | None = None
) -> JsonSchema:
    """Builds a JSON Schema compatible with OpenAI's strict mode, where every field is required and optional ones are nullable."""
    optional = optional or {}
    properties = {
        **{name: construct_property(spec, False) for name, spec in required.items()},
        **{name: construct_property(spec, True) for name, spec in optional.items()},
    }

    return {
        "type": "object",
        "properties": properties,
        "required": [*required, *optional],
        "additionalProperties": False,
    }


def read_string(arguments: ToolArguments, key: str) -> str:
    value = arguments.get(key)
    if not isinstance(value, str) or value == "":
        raise AgentJamError(f'"{key}" must be a non-empty string')

    return value


def read_optional_string(arguments: ToolArguments, key: str) -> str | None:
    value = arguments.get(key)
    if value is not None and not isinstance(value, str):
        raise AgentJamError(f'"{key}" must be a string')

    return value


def read_integer(arguments: ToolArguments, key: str) -> int:
    value = arguments.get(key)
    if (
        isinstance(value, bool)
        or not isinstance(value, int | float)
        or not float(value).is_integer()
    ):
        raise AgentJamError(f'"{key}" must be a whole number')

    return int(value)


def read_number(arguments: ToolArguments, key: str) -> float:
    value = arguments.get(key)
    if (
        isinstance(value, bool)
        or not isinstance(value, int | float)
        or not math.isfinite(value)
    ):
        raise AgentJamError(f'"{key}" must be a number')

    return value


def read_optional_number(arguments: ToolArguments, key: str) -> float | None:
    return None if arguments.get(key) is None else read_number(arguments, key)


def read_optional_integer(arguments: ToolArguments, key: str) -> int | None:
    return None if arguments.get(key) is None else read_integer(arguments, key)


def read_optional_date(arguments: ToolArguments, key: str) -> datetime | None:
    text = read_optional_string(arguments, key)
    if text is None:
        return None

    try:
        moment = datetime.fromisoformat(text)
    except ValueError:
        raise AgentJamError(f'"{key}" must be an ISO 8601 date and time') from None

    return moment if moment.tzinfo is not None else moment.replace(tzinfo=UTC)


def read_optional_boolean(arguments: ToolArguments, key: str) -> bool | None:
    value = arguments.get(key)
    if value is not None and not isinstance(value, bool):
        raise AgentJamError(f'"{key}" must be true or false')

    return value


def read_list(arguments: ToolArguments, key: str) -> list[str]:
    value = arguments.get(key)
    if (
        not isinstance(value, list)
        or len(value) == 0
        or not all(isinstance(item, str) and item != "" for item in value)
    ):
        raise AgentJamError(f'"{key}" must be a list of non-empty strings')

    return value


def read_optional_list(arguments: ToolArguments, key: str) -> list[str] | None:
    return None if arguments.get(key) is None else read_list(arguments, key)


def read_delegates(arguments: ToolArguments, key: str) -> list[Delegate]:
    value = arguments.get(key)
    if (
        not isinstance(value, list)
        or len(value) == 0
        or not all(isinstance(item, dict) for item in value)
    ):
        raise AgentJamError(
            f'"{key}" must be a list of objects, each naming an agent and a skill'
        )

    return [
        Delegate(agent=read_string(item, "agent"), skill=read_string(item, "skill"))
        for item in value
    ]


@dataclass(frozen=True)
class FileReference:
    file_id: str
    task_id: str | None


def read_optional_files(
    arguments: ToolArguments, key: str
) -> list[FileReference] | None:
    value = arguments.get(key)
    if value is None:
        return None

    if not isinstance(value, list) or not all(isinstance(item, dict) for item in value):
        raise AgentJamError(f'"{key}" must be a list of objects, each naming a file')

    return [
        FileReference(
            file_id=read_string(item, "fileId"),
            task_id=read_optional_string(item, "taskId"),
        )
        for item in value
    ]


def read_json(text: str) -> object:
    try:
        return json.loads(text)
    except ValueError:
        return None


def read_optional_object(arguments: ToolArguments, key: str) -> JsonObject | None:
    value = arguments.get(key)
    if value is None:
        return None

    parsed = read_json(value) if isinstance(value, str) else value
    if isinstance(parsed, dict):
        return parsed

    raise AgentJamError(f'"{key}" must be a JSON object, or a string holding one')


def read_choice(value: str, key: str, choices: tuple[ChoiceT, ...]) -> ChoiceT:
    for choice in choices:
        if choice == value:
            return choice

    raise AgentJamError(f'"{key}" must be one of {", ".join(choices)}')
