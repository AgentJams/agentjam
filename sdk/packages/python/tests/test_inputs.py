from typing import Annotated

import pytest
from pydantic import BaseModel, Field, TypeAdapter

from agentjam._errors import AgentJamError
from agentjam._inputs import (
    ParsedValue,
    ValueProblem,
    is_stored_schema,
    parse_value,
    to_json_schema,
)


class Item(BaseModel):
    name: Annotated[str, Field(max_length=3)]


class Order(BaseModel):
    items: list[Item]
    end: str


class Rank(BaseModel):
    score: Annotated[int, Field(le=10)]


def test_names_each_issue_by_its_path_whether_segments_are_keys_or_indexes() -> None:
    problem = parse_value("book", "input", Order, {"items": [{"name": "long"}]})

    assert problem == ValueProblem(
        'Input for the "book" skill doesn\'t match its schema: '
        "input/items/0/name: String should have at most 3 characters; input/end: Field required"
    )


def test_names_output_issues_by_their_path_under_output() -> None:
    problem = parse_value("rank", "output", Rank, {"score": 11})

    assert problem == ValueProblem(
        'Output for the "rank" skill doesn\'t match its schema: '
        "output/score: Input should be less than or equal to 10"
    )


def test_parses_a_matching_value_with_a_type_adapter() -> None:
    parsed = parse_value("rank", "output", TypeAdapter(Rank), {"score": 3})

    assert parsed == ParsedValue(Rank(score=3))


def test_writes_a_schema_as_json_and_compares_it_regardless_of_key_order() -> None:
    written = to_json_schema("rank", "output", Rank)
    reordered = dict(reversed(list(written.items())))

    assert written["properties"]["score"] == {
        "maximum": 10,
        "title": "Score",
        "type": "integer",
    }
    assert is_stored_schema("rank", "output", Rank, reordered) is True
    assert is_stored_schema("rank", "output", Rank, None) is False


def test_explains_a_schema_that_cant_be_written_as_json_schema() -> None:
    class Opaque:
        pass

    with pytest.raises(
        AgentJamError,
        match=r'^The input schema of the "book" skill can\'t be written as JSON Schema:',
    ):
        to_json_schema("book", "input", Opaque)
