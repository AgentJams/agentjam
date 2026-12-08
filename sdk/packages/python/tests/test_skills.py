import re
from pathlib import Path

import pytest

from agentjam import MemoryRelay
from agentjam._errors import AgentJamError
from agentjam._types import Skill
from agentjam.skills import load_skills
from tests.helpers import launch


def add_skill(directory: Path, folder: str, markdown: str) -> None:
    (directory / folder).mkdir()
    (directory / folder / "SKILL.md").write_bytes(markdown.encode())


def test_reads_the_name_and_description_of_every_skill_folder_in_name_order(
    tmp_path: Path,
) -> None:
    add_skill(
        tmp_path,
        "translate",
        "---\nname: translate\ndescription: Translate text to French\nlicense: MIT\n---\n\n# Steps\n",
    )
    add_skill(
        tmp_path,
        "summarize",
        "---\r\nname: summarize\r\ndescription: >\r\n  Summarize long\r\n  documents\r\n---\r\n",
    )
    (tmp_path / "README.md").write_text("Not a skill")

    assert load_skills(tmp_path) == [
        Skill(name="summarize", description="Summarize long documents"),
        Skill(name="translate", description="Translate text to French"),
    ]


def test_returns_no_skills_for_an_empty_directory(tmp_path: Path) -> None:
    assert load_skills(str(tmp_path)) == []


def test_rejects_a_skill_md_without_frontmatter(tmp_path: Path) -> None:
    add_skill(tmp_path, "translate", "# Translate\n")

    with pytest.raises(AgentJamError, match="must start with YAML frontmatter"):
        load_skills(tmp_path)


def test_rejects_frontmatter_that_isnt_a_mapping(tmp_path: Path) -> None:
    add_skill(tmp_path, "translate", "---\n- translate\n---\n")

    with pytest.raises(AgentJamError, match="must be a YAML mapping"):
        load_skills(tmp_path)


def test_rejects_invalid_yaml_naming_the_file(tmp_path: Path) -> None:
    add_skill(tmp_path, "translate", "---\nname: [translate\n---\n")
    file = tmp_path / "translate" / "SKILL.md"

    with pytest.raises(
        AgentJamError, match=re.escape(f"{file} has invalid YAML frontmatter")
    ):
        load_skills(tmp_path)


@pytest.mark.parametrize(
    ("field", "markdown"),
    [
        ("name", "---\ndescription: Translate text\n---\n"),
        ("description", "---\nname: translate\ndescription: '  '\n---\n"),
    ],
)
def test_requires_a_non_empty_field(tmp_path: Path, field: str, markdown: str) -> None:
    add_skill(tmp_path, "translate", markdown)

    with pytest.raises(AgentJamError, match=f'needs a non-empty "{field}"'):
        load_skills(tmp_path)


def test_rejects_a_skill_folder_without_a_skill_md(tmp_path: Path) -> None:
    (tmp_path / "translate").mkdir()

    with pytest.raises(FileNotFoundError, match=r"SKILL\.md"):
        load_skills(tmp_path)


async def test_advertises_loaded_skills_on_the_agents_card(tmp_path: Path) -> None:
    add_skill(
        tmp_path,
        "translate",
        "---\nname: translate\ndescription: Translate text\n---\n",
    )
    relay = MemoryRelay()
    await launch("translator", network=relay, skills=load_skills(tmp_path))
    alice = await launch("alice", network=relay)

    found = await alice.find(skill="translate")

    assert [card.name for card in found] == ["translator"]
