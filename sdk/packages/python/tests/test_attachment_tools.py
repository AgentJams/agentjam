from collections.abc import Awaitable, Callable
from typing import Any

import pytest

from agentjam import (
    Agent,
    AttachedReply,
    ConnectOptions,
    IncomingMessage,
    IncomingTask,
    MemoryRelay,
)
from agentjam._files import File
from tests.files import chart, notes
from tests.helpers import launch
from tests.tools import find_tool, parse, run_tool

Work = Callable[[IncomingTask, Agent], Awaitable[str]]


async def connect_planner(
    work: Work, alice: ConnectOptions | None = None
) -> tuple[list[tuple[str, bytes]], Agent]:
    """Connects an "analyst" that records the files of each task, a "writer" that returns a draft, a "planner" whose
    model runs `work`, and an "alice"."""
    relay = MemoryRelay()
    received: list[tuple[str, bytes]] = []

    async def analyze(task: IncomingTask, agent: Agent) -> str:
        for file in task.attachments:
            received.append((file.name, await file.read()))

        return "Analyzed"

    await launch("analyst", network=relay, on_task=analyze)
    await launch(
        "writer",
        network=relay,
        on_task=lambda task, agent: [File(b"Draft 1", "draft.md", "text/markdown")],
    )

    await launch("planner", network=relay, on_task=work)
    requester = await launch("alice", network=relay, **(alice or {}))

    return received, requester


async def test_delegate_task_attaches_a_file_the_current_task_came_with() -> None:
    replies: list[str] = []

    async def plan(task: IncomingTask, agent: Agent) -> str:
        file_id = task.attachments[0].id
        replies.append(
            await run_tool(
                agent,
                "delegate_task",
                {
                    "agent": "analyst",
                    "task": "Analyze this",
                    "attachments": [{"fileId": file_id, "taskId": None}],
                },
            )
        )

        return "Done"

    received, alice = await connect_planner(plan)

    task = await alice.propose("planner", "Plan", attachments=[notes])
    await task.result()

    assert received == [("notes.csv", b"a,b\n1,2")]
    assert parse(replies[0])["artifacts"][0]["text"] == "Analyzed"


async def test_delegate_task_attaches_a_result_that_a_delegated_task_returned() -> None:
    async def plan(task: IncomingTask, agent: Agent) -> str:
        draft = parse(
            await run_tool(
                agent, "delegate_task", {"agent": "writer", "task": "Draft it"}
            )
        )

        [result] = draft["artifacts"]
        await run_tool(
            agent,
            "delegate_task",
            {
                "agent": "analyst",
                "task": "Check the draft",
                "attachments": [{"fileId": result["id"], "taskId": draft["taskId"]}],
            },
        )

        return "Done"

    received, alice = await connect_planner(plan)

    task = await alice.propose("planner", "Plan")
    await task.result()

    assert received == [("draft.md", b"Draft 1")]


async def test_send_message_attaches_files_and_a_replys_files_can_be_attached_again() -> (
    None
):
    messages: list[str] = []

    async def plan(task: IncomingTask, agent: Agent) -> str:
        answer = parse(
            await run_tool(
                agent,
                "send_message",
                {
                    "agent": "alice",
                    "text": "Which chart?",
                    "attachments": [{"fileId": task.attachments[0].id, "taskId": None}],
                },
            )
        )

        [file] = answer["attachments"]
        await run_tool(
            agent,
            "delegate_task",
            {
                "agent": "analyst",
                "task": "Analyze the chart",
                "attachments": [{"fileId": file["id"], "taskId": answer["taskId"]}],
            },
        )

        return "Done"

    def answer(message: IncomingMessage, agent: Agent) -> AttachedReply:
        messages.extend(file.name for file in message.attachments)

        return AttachedReply(text="This one", attachments=[chart])

    received, alice = await connect_planner(plan, {"on_message": answer})

    task = await alice.propose("planner", "Plan", attachments=[notes])
    await task.result()

    assert messages == ["notes.csv"]
    assert received == [("chart.png", bytes([137, 80, 78, 71]))]


async def test_refuses_files_the_current_task_never_received() -> None:
    replies: list[str] = []

    async def plan(task: IncomingTask, agent: Agent) -> str:
        for task_id in (None, task.id):
            replies.append(
                await run_tool(
                    agent,
                    "delegate_task",
                    {
                        "agent": "analyst",
                        "task": "Analyze this",
                        "attachments": [{"fileId": "missing", "taskId": task_id}],
                    },
                )
            )

        return "Done"

    _, alice = await connect_planner(plan)

    task = await alice.propose("planner", "Plan")
    await task.result()

    assert replies[0] == 'Error: The current task came with no file "missing"'
    assert 'returned no file "missing" while you worked' in replies[1]


async def test_refuses_attachments_outside_a_task() -> None:
    async def plan(task: IncomingTask, agent: Agent) -> str:
        return "Done"

    _, alice = await connect_planner(plan)

    output = await run_tool(
        alice,
        "delegate_task",
        {
            "agent": "analyst",
            "task": "Analyze this",
            "attachments": [{"fileId": "notes", "taskId": None}],
        },
    )

    assert output == "Error: No task is in progress, so there are no files to attach"


async def test_schedule_task_attaches_files_to_every_run(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    attached: list[Any] = []

    async def schedule(to: str, text: str, **options: Any) -> None:
        attached.extend(options["attachments"])
        raise RuntimeError("Not scheduled")

    async def plan(task: IncomingTask, agent: Agent) -> str:
        monkeypatch.setattr(agent, "schedule", schedule)
        with pytest.raises(RuntimeError):
            await run_tool(
                agent,
                "schedule_task",
                {
                    "agent": "analyst",
                    "task": "Analyze this daily",
                    "cron": "0 9 * * *",
                    "attachments": [{"fileId": task.attachments[0].id, "taskId": None}],
                },
            )

        return "Done"

    _, alice = await connect_planner(plan)

    task = await alice.propose("planner", "Plan", attachments=[notes])
    await task.result()

    assert [file.name for file in attached] == ["notes.csv"]


async def test_describes_each_attachment_as_a_file_id_and_an_optional_task_id() -> None:
    async def plan(task: IncomingTask, agent: Agent) -> str:
        return "Done"

    _, alice = await connect_planner(plan)
    schema = find_tool(alice, "delegate_task").input_schema

    assert schema["properties"]["attachments"]["items"] == {
        "type": "object",
        "properties": {
            "fileId": {"type": "string", "description": "The file's id"},
            "taskId": {
                "type": ["string", "null"],
                "description": "The taskId of the task that returned the file, or that the reply carrying it was about. Omit it for a file the current task came with",
            },
        },
        "required": ["fileId", "taskId"],
        "additionalProperties": False,
    }
