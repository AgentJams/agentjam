import json
from typing import Any

import pytest

from agentjam import Agent, NetworkTool, OutgoingTask


def find_tool(agent: Agent, name: str) -> NetworkTool:
    found = next((tool for tool in agent.tools if tool.name == name), None)
    assert found is not None, f"{agent.name} has no tool named {name}"

    return found


async def run_tool(agent: Agent, name: str, input: object) -> str:
    """Runs the agent's network tool `name`, returning only the text of its result, which is all most tests check."""
    return (await find_tool(agent, name).execute(input)).text


def parse(output: str) -> dict[str, Any]:
    parsed = json.loads(output)
    assert isinstance(parsed, dict), f"Expected a JSON object, not {output}"

    return parsed


def list_urls(output: dict[str, Any]) -> list[str]:
    return [action["url"] for action in output["actions"]]


class ProposeSpy:
    """Records the options of each `propose()` call the agent makes, and the tasks those calls return."""

    def __init__(self, agent: Agent, monkeypatch: pytest.MonkeyPatch) -> None:
        self.options: list[dict[str, Any]] = []
        self.tasks: list[OutgoingTask] = []
        self._propose = agent.propose
        monkeypatch.setattr(agent, "propose", self.propose)

    async def propose(self, to: str, text: str, **options: Any) -> OutgoingTask:
        self.options.append(options)
        task = await self._propose(to, text, **options)
        self.tasks.append(task)

        return task
