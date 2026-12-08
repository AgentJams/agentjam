import json
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Literal

from jsonschema import Draft202012Validator
from jsonschema.exceptions import ValidationError as SchemaViolation
from jsonschema.exceptions import best_match
from pydantic import TypeAdapter, ValidationError
from pydantic_core import ErrorDetails

from agentjam._errors import AgentJamError
from agentjam._types import InputSchema, JsonObject, JsonSchema, SkillCard, TriggerCard

SchemaField = Literal["input", "output"]
"""Which of a skill's values a schema describes: its tasks' input or their output."""

Describe = Callable[[SchemaViolation], str]

TriggerField = Literal["config", "event"]
"""Which of a trigger's values a schema describes: its schedules' config or its events' data."""

LABELS: dict[SchemaField, str] = {"input": "Input", "output": "Output"}

TRIGGER_LABELS: dict[TriggerField, str] = {
    "config": "Config for",
    "event": "Event data of",
}

TRIGGER_ROOTS: dict[TriggerField, str] = {"config": "config", "event": "data"}


def describe_required(error: SchemaViolation) -> str:
    instance = error.instance if isinstance(error.instance, dict) else {}
    required = error.validator_value if isinstance(error.validator_value, list) else []
    missing = next((name for name in required if name not in instance), "")

    return f"must have required property '{missing}'"


def describe_type(error: SchemaViolation) -> str:
    types = error.validator_value

    return f"must be {','.join(types) if isinstance(types, list) else types}"


DESCRIPTIONS: dict[str, Describe] = {
    "type": describe_type,
    "required": describe_required,
    "additionalProperties": lambda _: "must NOT have additional properties",
    "unevaluatedProperties": lambda _: "must NOT have unevaluated properties",
    "enum": lambda _: "must be equal to one of the allowed values",
    "const": lambda _: "must be equal to constant",
    "format": lambda error: f'must match format "{error.validator_value}"',
    "pattern": lambda error: f'must match pattern "{error.validator_value}"',
    "minimum": lambda error: f"must be >= {error.validator_value}",
    "maximum": lambda error: f"must be <= {error.validator_value}",
    "exclusiveMinimum": lambda error: f"must be > {error.validator_value}",
    "exclusiveMaximum": lambda error: f"must be < {error.validator_value}",
    "multipleOf": lambda error: f"must be multiple of {error.validator_value}",
    "minLength": lambda error: (
        f"must NOT have fewer than {error.validator_value} characters"
    ),
    "maxLength": lambda error: (
        f"must NOT have more than {error.validator_value} characters"
    ),
    "minItems": lambda error: f"must NOT have fewer than {error.validator_value} items",
    "maxItems": lambda error: f"must NOT have more than {error.validator_value} items",
    "minProperties": lambda error: (
        f"must NOT have fewer than {error.validator_value} properties"
    ),
    "maxProperties": lambda error: (
        f"must NOT have more than {error.validator_value} properties"
    ),
    "uniqueItems": lambda _: "must NOT have duplicate items",
    "anyOf": lambda _: "must match a schema in anyOf",
    "oneOf": lambda _: "must match exactly one schema in oneOf",
    "not": lambda _: "must NOT be valid",
}


@dataclass(frozen=True, slots=True)
class ParsedValue:
    """A task's input or output as its skill's schema parsed it."""

    value: Any


@dataclass(frozen=True, slots=True)
class ValueProblem:
    """Why a skill's schema refused a task's input or output."""

    problem: str


def construct_adapter(schema: InputSchema[Any]) -> TypeAdapter[Any]:
    return schema if isinstance(schema, TypeAdapter) else TypeAdapter(schema)


def write_json_schema(schema: InputSchema[Any], owner: str) -> JsonSchema:
    try:
        written = construct_adapter(schema).json_schema(mode="validation")

        return dict(json.loads(json.dumps(written)))
    except Exception as error:
        raise AgentJamError(
            f"The {owner} can't be written as JSON Schema: {error}"
        ) from error


def to_json_schema(
    skill: str, field: SchemaField, schema: InputSchema[Any]
) -> JsonSchema:
    """Writes a skill's input or output schema as JSON Schema 2020-12, as the relay stores it."""
    return write_json_schema(schema, f'{field} schema of the "{skill}" skill')


def to_config_json_schema(
    trigger: str, config: JsonSchema | InputSchema[Any]
) -> JsonSchema:
    """Writes a trigger's config schema as JSON Schema 2020-12, as agent cards publish it, keeping a JSON Schema as is."""
    if isinstance(config, dict):
        return config

    return write_json_schema(config, f'config schema of the "{trigger}" trigger')


def is_stored_schema(
    skill: str,
    field: SchemaField,
    schema: InputSchema[Any],
    stored: JsonSchema | None,
) -> bool:
    """Checks that a skill's input or output schema is the one stored on the relay, regardless of key order."""
    return to_json_schema(skill, field, schema) == stored


def describe_issue(root: str, issue: ErrorDetails) -> str:
    path = "/".join(str(segment) for segment in (root, *issue["loc"]))

    return f"{path}: {issue['msg']}"


def parse_value(
    skill: str,
    field: SchemaField,
    schema: InputSchema[Any],
    value: JsonObject | None,
) -> ParsedValue | ValueProblem:
    """Parses a task's input or output with its skill's schema, running the validators its JSON Schema leaves out."""
    try:
        return ParsedValue(construct_adapter(schema).validate_python(value))
    except ValidationError as error:
        problems = "; ".join(describe_issue(field, issue) for issue in error.errors())

        return ValueProblem(
            f'{LABELS[field]} for the "{skill}" skill doesn\'t match its schema: {problems}'
        )


def parse_trigger_value(
    trigger: str, field: TriggerField, schema: InputSchema[Any], value: Any
) -> ParsedValue | ValueProblem:
    """Parses a schedule's config or an event's data with its trigger's schema, running what its JSON Schema leaves
    out."""
    try:
        return ParsedValue(construct_adapter(schema).validate_python(value))
    except ValidationError as error:
        root = TRIGGER_ROOTS[field]
        problems = "; ".join(describe_issue(root, issue) for issue in error.errors())

        return ValueProblem(
            f'{TRIGGER_LABELS[field]} the "{trigger}" trigger doesn\'t match its schema: {problems}'
        )


def escape_pointer(part: str | int) -> str:
    return str(part).replace("~", "~0").replace("/", "~1")


def describe_violation(error: SchemaViolation, name: str) -> str:
    """Describes a validation error the way Ajv's `errorsText` does, prefixed with the data's `name` and path."""
    path = "".join(f"/{escape_pointer(part)}" for part in error.absolute_path)
    describe = DESCRIPTIONS.get(str(error.validator))
    message = describe(error) if describe else error.message

    return f"{name}{path} {message}"


def find_value_problem(schema: JsonSchema, value: Any, name: str) -> str | None:
    validator = Draft202012Validator(
        schema, format_checker=Draft202012Validator.FORMAT_CHECKER
    )
    error = best_match(validator.iter_errors(value))

    return None if error is None else describe_violation(error, name)


def input_problem(input: JsonObject | None, skill: SkillCard | None) -> str | None:
    """Describes why a proposal's input doesn't suit the stored skill it calls for, as the network refuses it."""
    if input is None:
        if skill and skill.input_schema is not None:
            return f'The "{skill.name}" skill has an input schema, so the proposal must include input'

        return None

    if skill is None or skill.input_schema is None:
        return "Only a proposal for a skill with an input schema can include input"

    problem = find_value_problem(skill.input_schema, input, "input")
    if problem is None:
        return None

    return f'Input for the "{skill.name}" skill doesn\'t match its schema: {problem}'


def output_problem(output: JsonObject | None, skill: SkillCard | None) -> str | None:
    """Describes why a task's output doesn't suit the stored skill it calls for."""
    if output is None:
        if skill and skill.output_schema is not None:
            return f'The "{skill.name}" skill has an output schema, so its tasks must call set_output() before they complete'

        return None

    if skill is None or skill.output_schema is None:
        return "Only a task of a skill with an output schema can set output"

    problem = find_value_problem(skill.output_schema, output, "output")
    if problem is None:
        return None

    return f'Output for the "{skill.name}" skill doesn\'t match its schema: {problem}'


def config_problem(trigger: TriggerCard, config: dict[str, Any]) -> str | None:
    """Describes why a subscription's config doesn't match the schema of the trigger it subscribes to."""
    problem = find_value_problem(trigger.config, config, "config")
    if problem is None:
        return None

    return (
        f'Config for the "{trigger.name}" trigger doesn\'t match its schema: {problem}'
    )
