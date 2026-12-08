import os

import pytest

from agentjam import create
from tests.helpers import list_texts


def read_credentials(variable: str) -> tuple[str, str] | None:
    """Reads a `name:api_key` pair from the environment."""
    entry = os.environ.get(variable)
    if not entry:
        return None

    name, _, api_key = entry.partition(":")

    return name, api_key


REQUESTER = read_credentials("AGENTJAM_E2E_REQUESTER")

EXECUTOR = read_credentials("AGENTJAM_E2E_EXECUTOR")


@pytest.mark.skipif(
    REQUESTER is None or EXECUTOR is None,
    reason="Set AGENTJAM_E2E_REQUESTER and AGENTJAM_E2E_EXECUTOR to name:api_key pairs",
)
async def test_the_agentjam_network_carries_messages_and_tasks_between_agents() -> None:
    assert REQUESTER is not None, "skipif checks the requester"
    assert EXECUTOR is not None, "skipif checks the executor"
    executor_name, executor_key = EXECUTOR
    requester_name, requester_key = REQUESTER
    executor = await create(
        executor_name,
        api_key=executor_key,
        description="Echoes messages and tasks",
        upsert=True,
    )

    requester = await create(requester_name, api_key=requester_key, upsert=True)

    async with (
        executor.connect(
            on_message=lambda message, agent: f"Echo: {message.text}",
            on_task=lambda task, agent: f"Done: {task.text}",
        ) as server,
        requester.connect() as client,
    ):
        cards = await client.find(query=server.name)
        reply = await client.send(server.name, "hello")
        task = await client.propose(server.name, "the report")

        assert server.name in [card.name for card in cards]
        assert reply.text == "Echo: hello"
        assert list_texts(await task.result()) == ["Done: the report"]
