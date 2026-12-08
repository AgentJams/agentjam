"""Loads skills from Agent Skills folders, whose `SKILL.md` frontmatter names and describes each one."""

import re
from pathlib import Path

import yaml

from agentjam._errors import AgentJamError, describe_error
from agentjam._types import Skill

__all__ = ["load_skills"]

FRONTMATTER = re.compile(r"---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|\Z)")


def parse_yaml(text: str, file: Path) -> object:
    try:
        return yaml.safe_load(text)
    except yaml.YAMLError as error:
        raise AgentJamError(
            f"{file} has invalid YAML frontmatter: {describe_error(error)}"
        ) from error


def read_field(metadata: dict[object, object], name: str, file: Path) -> str:
    value = metadata.get(name)
    if not isinstance(value, str) or not value.strip():
        raise AgentJamError(f'{file} needs a non-empty "{name}" in its frontmatter')

    return value.strip()


def parse_skill(markdown: str, file: Path) -> Skill:
    found = FRONTMATTER.match(markdown)
    if found is None:
        raise AgentJamError(
            f"{file} must start with YAML frontmatter between --- lines"
        )

    metadata = parse_yaml(found[1], file)
    if not isinstance(metadata, dict):
        raise AgentJamError(f"{file} frontmatter must be a YAML mapping")

    return Skill(
        name=read_field(metadata, "name", file),
        description=read_field(metadata, "description", file),
    )


def load_skills(directory: str | Path) -> list[Skill]:
    """Loads the skills in `directory`, where each subdirectory is an Agent Skills folder with a `SKILL.md`.

    Only the frontmatter's `name` and `description` are advertised.

    Args:
        directory: The path of the folder containing the skill folders.
    Returns:
        The skills, sorted by folder name.
    Raises:
        AgentJamError: If a `SKILL.md` lacks valid frontmatter with a `name` and `description`.
    """
    folders = sorted(entry for entry in Path(directory).iterdir() if entry.is_dir())

    return [
        parse_skill(
            (folder / "SKILL.md").read_text(encoding="utf-8"), folder / "SKILL.md"
        )
        for folder in folders
    ]
