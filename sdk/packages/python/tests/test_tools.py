import asyncio
import json
from datetime import UTC, datetime
from unittest.mock import AsyncMock

import pytest

from agentjam import (
    Agent,
    AgentJamError,
    AgentNotFoundError,
    AttachedReply,
    ForwardSettings,
    HistoryPage,
    IncomingMessage,
    IncomingTask,
    MemoryRelay,
    PastTask,
    Review,
    ReviewPage,
    Skill,
    TaskPage,
    TaskQuery,
    TaskRef,
    network_tool_names,
)
from agentjam._files import File, RemoteFile
from agentjam._protocol import RecappedArtifactRef, TaskRecapRef
from agentjam._tools.shared import ToolResult
from agentjam._types import (
    Dispute,
    HistoryQuery,
    ReviewDraft,
    ReviewQuery,
    TextArtifact,
    UpdateEvent,
)
from tests.files import chart
from tests.helpers import (
    AnyString,
    ExtendedRelay,
    collect,
    construct_task_relay,
    launch,
    list_texts,
)
from tests.scripted_relay import ScriptedRelay
from tests.tools import find_tool, parse, run_tool


def construct_recap(task_id: str) -> TaskRecapRef:
    """A recap of a drafted post, as a relay keeps it."""
    return TaskRecapRef(
        task_id=task_id,
        requester="alice",
        text="Draft a post",
        status="completed",
        updates=[],
        artifacts=[
            RecappedArtifactRef(artifact_id="draft", kind="text", text="Draft 1")
        ],
        history=[],
        created_at="2026-01-05T08:00:00.000Z",
        ended_at="2026-01-05T08:01:00.000Z",
    )


REVIEW = Review(
    id="review-1",
    task_id="t",
    requester="alice",
    executor="worker",
    rating=4,
    text="Solid",
    created_at="2026-11-03T12:00:00.000Z",
)


async def test_are_exposed_on_every_agent_with_json_schema_inputs() -> None:
    alice = await launch("alice", network=MemoryRelay())

    assert [tool.name for tool in alice.tools] == list(network_tool_names)
    for tool in alice.tools:
        assert tool.input_schema["type"] == "object"


async def test_can_be_turned_off_with_network_tools_false() -> None:
    alice = await launch("alice", network=MemoryRelay(), network_tools=False)

    assert alice.tools == []


async def test_can_be_narrowed_to_the_tools_network_tools_names_in_their_usual_order() -> (
    None
):
    alice = await launch(
        "alice", network=MemoryRelay(), network_tools=["deliver_file", "find_agents"]
    )

    assert [tool.name for tool in alice.tools] == ["find_agents", "deliver_file"]


async def test_refuse_to_connect_when_network_tools_names_a_tool_that_doesnt_exist() -> (
    None
):
    with pytest.raises(
        AgentJamError, match='The agent has no network tool named "find_agent"'
    ):
        await launch(
            "alice",
            network=MemoryRelay(),
            network_tools=["find_agent"],  # type: ignore[list-item]
        )


async def test_refuse_to_connect_when_the_agents_own_tools_use_the_same_names() -> None:
    relay = MemoryRelay()

    with pytest.raises(
        AgentJamError, match='Your agent already has a tool named "send_message"'
    ):
        await launch("alice", network=relay, tool_names=["send_message"])

    await launch(
        "carol", network=relay, tool_names=["send_message"], network_tools=False
    )
    await launch(
        "bob",
        network=relay,
        tool_names=["send_message"],
        network_tools=["find_agents"],
    )


async def test_find_agents_lists_matching_agents() -> None:
    relay = MemoryRelay()
    translator = await launch(
        "translator",
        network=relay,
        skills=[Skill(name="translate", description="Translate text into French")],
    )

    await launch("calculator", network=relay)
    alice = await launch("alice", network=relay)

    output = await run_tool(alice, "find_agents", {"skill": "translate"})

    assert json.loads(output) == [translator.card.to_wire()]


async def test_send_message_returns_the_reply_and_a_conversation_id_to_continue_with() -> (
    None
):
    relay = MemoryRelay()
    await launch(
        "counter",
        network=relay,
        on_message=lambda message, agent: f"turn {len(message.history) // 2 + 1}",
    )

    alice = await launch("alice", network=relay)

    first = parse(
        await run_tool(alice, "send_message", {"agent": "counter", "text": "one"})
    )
    second = parse(
        await run_tool(
            alice,
            "send_message",
            {
                "agent": "counter",
                "text": "two",
                "conversationId": first["conversationId"],
            },
        )
    )

    assert [first["reply"], second["reply"]] == ["turn 1", "turn 2"]
    assert first["attachments"] == []


async def test_send_message_changes_a_running_task_only_when_it_steers_and_otherwise_asks_about_it() -> (
    None
):
    relay = MemoryRelay()
    opened = asyncio.Event()
    finish = asyncio.Event()

    async def paint(task: IncomingTask, agent: Agent) -> str:
        task.open_inbox()
        opened.set()
        await finish.wait()

        return "Done"

    await launch(
        "designer",
        network=relay,
        on_message=lambda message, agent: "Halfway there",
        on_task=paint,
    )

    alice = await launch("alice", network=relay)
    task = await alice.propose("designer", "Paint the logo")
    about = {"agent": "designer", "taskId": task.id}

    await opened.wait()
    question = parse(
        await run_tool(alice, "send_message", {**about, "text": "Status?"})
    )
    change = parse(
        await run_tool(
            alice, "send_message", {**about, "text": "Make it blue", "steer": True}
        )
    )
    finish.set()

    assert question["reply"] == "Halfway there"
    assert change["reply"] == (
        "Passed your message to the running task, which reads it before its next step."
    )


async def test_send_message_describes_the_replys_files_and_resolves_with_them_for_adapters_to_show() -> (
    None
):
    relay = MemoryRelay()
    results: list[ToolResult] = []

    async def ask(task: IncomingTask, agent: Agent) -> str:
        send = find_tool(agent, "send_message")
        results.append(await send.execute({"agent": "alice", "text": "Which one?"}))

        return "Done"

    await launch("designer", network=relay, on_task=ask)
    alice = await launch(
        "alice",
        network=relay,
        on_message=lambda message, agent: AttachedReply(
            text="This one", attachments=[chart]
        ),
    )

    task = await alice.propose("designer", "Design a logo")
    await task.result()
    [result] = results

    assert parse(result.text) == {
        "reply": "This one",
        "conversationId": AnyString(),
        "taskId": task.id,
        "attachments": [
            {
                "id": AnyString(),
                "type": "file",
                "name": "chart.png",
                "mimeType": "image/png",
                "size": 4,
            }
        ],
    }
    assert [file.name for file in result.files] == ["chart.png"]


async def test_returns_expected_failures_to_the_model_as_text() -> None:
    relay = MemoryRelay()
    await launch("mute", network=relay)
    alice = await launch("alice", network=relay)

    messaged = await run_tool(alice, "send_message", {"agent": "ghost", "text": "hi"})
    delegated = await run_tool(alice, "delegate_task", {"agent": "mute", "task": "Go"})

    assert messaged == f"Error: {AgentNotFoundError('ghost')}"
    assert delegated == 'Error: mute rejected the task: "mute" does not accept tasks'


async def test_rate_agent_rates_a_delegated_task_and_list_reviews_pages_through_the_reviews() -> (
    None
):
    page = ReviewPage(reviews=[REVIEW], next="review-1")
    rate = AsyncMock(return_value=REVIEW)
    reviews = AsyncMock(return_value=page)
    relay = ExtendedRelay(MemoryRelay(), rate=rate, reviews=reviews)
    alice = await launch("alice", network=relay)

    rated = await run_tool(
        alice, "rate_agent", {"taskId": "t", "rating": 4, "text": "Solid"}
    )
    listed = await run_tool(
        alice, "list_reviews", {"agent": "worker", "cursor": "review-0"}
    )

    assert parse(rated) == REVIEW.to_wire()
    assert parse(listed) == page.to_wire()
    rate.assert_awaited_once_with(ReviewDraft(task_id="t", rating=4, text="Solid"))
    reviews.assert_awaited_once_with("worker", ReviewQuery(cursor="review-0"))


async def test_rate_agent_returns_relay_refusals_as_text() -> None:
    alice = await launch("alice", network=MemoryRelay())

    output = await run_tool(alice, "rate_agent", {"taskId": "t", "rating": 5})

    assert output == "Error: This relay doesn't support reviews"


async def test_dispute_task_disputes_a_delegated_task_and_reports_relays_without_disputes() -> (
    None
):
    reason = "The chart it delivered plots the wrong quarter."
    opened = Dispute(task_id="t", status="open", charged_cents=500)
    dispute = AsyncMock(return_value=opened)
    alice = await launch("alice", network=ExtendedRelay(MemoryRelay(), dispute=dispute))
    bob = await launch("bob", network=MemoryRelay())

    disputed = await run_tool(alice, "dispute_task", {"taskId": "t", "reason": reason})
    refused = await run_tool(bob, "dispute_task", {"taskId": "t", "reason": reason})

    assert parse(disputed) == opened.to_wire()
    assert refused == "Error: This relay doesn't support disputes"
    dispute.assert_awaited_once_with("t", reason)


async def test_list_tasks_lists_delegated_tasks_through_the_relay_filtered_as_the_model_asks() -> (
    None
):
    page = TaskPage(tasks=[], next="c2")
    tasks = AsyncMock(return_value=page)
    alice = await launch("alice", network=construct_task_relay(tasks))
    tool = find_tool(alice, "list_tasks")

    output = await run_tool(
        alice,
        "list_tasks",
        {
            "statuses": ["working", "failed"],
            "agent": "worker",
            "watch": "batch",
            "unread": True,
            "cursor": "c1",
        },
    )

    assert tool.input_schema["properties"]["unread"]["type"] == ["boolean", "null"]
    assert parse(output) == page.to_wire()
    tasks.assert_awaited_once_with(
        TaskQuery(
            statuses=["working", "failed"],
            agent="worker",
            watch="batch",
            unread=True,
            cursor="c1",
        )
    )


async def test_list_tasks_tells_the_model_when_the_relay_doesnt_list_tasks() -> None:
    alice = await launch("alice", network=MemoryRelay())

    assert await run_tool(alice, "list_tasks", {}) == (
        "Error: This relay doesn't list tasks"
    )


async def test_delegate_task_follows_up_on_an_ended_task_send_message_asks_about_it_and_recall_task_recalls_it() -> (
    None
):
    relay = ScriptedRelay()
    seen: list[str | None] = []

    def note(message: IncomingMessage, agent: Agent) -> str:
        seen.append(message.task.id if message.task is not None else None)

        return "Noted"

    worker = await launch(
        "worker",
        network=relay,
        on_task=lambda task, agent: f"Draft {2 if task.previous else 1}",
        on_message=note,
    )

    alice = await launch("alice", network=relay)

    first = parse(
        await run_tool(
            alice, "delegate_task", {"agent": "worker", "task": "Draft a post"}
        )
    )
    recap = construct_recap(first["taskId"])

    async def recall(task: TaskRef) -> TaskRecapRef:
        return recap

    relay.recall = recall
    relay.recap_next(recap)
    relay.recap_next(recap)
    second = parse(
        await run_tool(
            alice,
            "delegate_task",
            {"agent": "worker", "task": "Shorter", "follows": first["taskId"]},
        )
    )
    await run_tool(
        alice,
        "send_message",
        {"agent": "worker", "text": "Thanks", "taskId": second["taskId"]},
    )
    recalled = parse(
        await run_tool(
            worker, "recall_task", {"requester": "alice", "taskId": first["taskId"]}
        )
    )

    assert [artifact["text"] for artifact in second["artifacts"]] == ["Draft 2"]
    assert seen == [first["taskId"]]
    assert recalled["id"] == first["taskId"]
    assert [
        (artifact["type"], artifact["text"]) for artifact in recalled["artifacts"]
    ] == [("text", "Draft 1")]


async def test_list_past_tasks_lists_the_current_tasks_past_ones_by_the_task_id_recall_task_takes() -> (
    None
):
    relay = ScriptedRelay()
    listed: list[str] = []

    async def answer_history(anchor: TaskRef, query: HistoryQuery) -> HistoryPage:
        return HistoryPage(
            tasks=[
                PastTask(
                    requester="alice",
                    id="t0",
                    status="completed",
                    has_result=True,
                    created_at=datetime(2026, 1, 5, 8, tzinfo=UTC),
                    ended_at=datetime(2026, 1, 5, 8, 1, tzinfo=UTC),
                )
            ]
        )

    async def draft(task: IncomingTask, agent: Agent) -> str:
        listed.append(await run_tool(agent, "list_past_tasks", {}))

        return "Draft"

    relay.history = answer_history
    await launch("worker", network=relay, on_task=draft)

    alice = await launch("alice", network=relay)
    await (await alice.propose("worker", "1")).result()

    assert [parse(output) for output in listed] == [
        {
            "tasks": [
                {
                    "taskId": "t0",
                    "requester": "alice",
                    "status": "completed",
                    "hasResult": True,
                    "createdAt": "2026-01-05T08:00:00Z",
                    "endedAt": "2026-01-05T08:01:00Z",
                }
            ]
        },
    ]


async def test_publish_update_sends_progress_for_the_current_task_revising_an_earlier_update_by_its_update_id() -> (
    None
):
    relay = MemoryRelay()

    async def report(task: IncomingTask, agent: Agent) -> str:
        sent = await run_tool(
            agent, "publish_update", {"text": "Editing main.ts", "status": "working"}
        )
        update_id = json.loads(sent)["updateId"]
        await run_tool(
            agent, "publish_update", {"text": "Edited main.ts", "updateId": update_id}
        )
        await run_tool(
            agent, "publish_update", {"text": "Tests failed", "status": "failed"}
        )

        return "Done"

    await launch("worker", network=relay, on_task=report)

    alice = await launch("alice", network=relay)

    task = await alice.propose("worker", "Go")
    events = await collect(task.events())
    updates = [event for event in events if isinstance(event, UpdateEvent)]

    assert [(update.text, update.status) for update in updates] == [
        ("Editing main.ts", "working"),
        ("Edited main.ts", "completed"),
        ("Tests failed", "failed"),
    ]
    assert updates[0].key == updates[1].key != updates[2].key


async def test_forward_artifact_delivers_an_artifact_a_delegated_task_returned_as_a_result_of_the_current_task() -> (
    None
):
    relay = MemoryRelay()
    await launch(
        "worker",
        network=relay,
        on_task=lambda task, agent: ["Summary", File(b"abc", "data.csv", "text/csv")],
    )

    replies: list[str] = []

    async def plan(task: IncomingTask, agent: Agent) -> str:
        delegated = parse(
            await run_tool(
                agent, "delegate_task", {"agent": "worker", "task": "Summarize"}
            )
        )
        artifacts = [*delegated["artifacts"], {"id": "missing"}]
        for artifact in artifacts:
            replies.append(
                await run_tool(
                    agent,
                    "forward_artifact",
                    {"taskId": delegated["taskId"], "artifactId": artifact["id"]},
                )
            )

        return "Forwarded"

    await launch("planner", network=relay, on_task=plan)

    alice = await launch("alice", network=relay)

    task = await alice.propose("planner", "Go")
    summary, forwarded, done = await task.result()

    assert list_texts([summary, done]) == ["Summary", "Forwarded"]
    assert isinstance(forwarded, RemoteFile)
    assert await forwarded.file() == File(b"abc", "data.csv", "text/csv")
    assert all(reply.startswith("Forwarded artifact ") for reply in replies[:2])
    assert 'returned no artifact "missing"' in replies[2]


async def test_offers_no_forward_artifact_unless_forward_files_allows_it() -> None:
    agent = await launch(
        "alice", network=MemoryRelay(), forward=ForwardSettings(files=False)
    )

    assert "forward_artifact" not in [tool.name for tool in agent.tools]


async def test_deliver_file_delivers_a_named_file_as_an_artifact_of_the_current_task() -> (
    None
):
    relay = MemoryRelay()

    async def deliver(task: IncomingTask, agent: Agent) -> str:
        await run_tool(
            agent,
            "deliver_file",
            {"name": "data.csv", "content": "a,b\n1,2\n", "mimeType": "text/csv"},
        )

        return await run_tool(
            agent,
            "deliver_file",
            {"name": "notes.txt", "content": "Plain notes", "mimeType": None},
        )

    await launch("worker", network=relay, on_task=deliver)

    alice = await launch("alice", network=relay)

    task = await alice.propose("worker", "Go")

    assert [
        TextArtifact(
            id=AnyString(),  # type: ignore[arg-type]
            text="a,b\n1,2\n",
            name="data.csv",
            mime_type="text/csv",
        ),
        TextArtifact(id=AnyString(), text="Plain notes", name="notes.txt"),  # type: ignore[arg-type]
        TextArtifact(id=AnyString(), text="Delivered notes.txt."),  # type: ignore[arg-type]
    ] == await task.result()


async def test_deliver_file_requires_a_name_and_content_while_a_task_is_in_progress() -> (
    None
):
    relay = MemoryRelay()
    outputs: list[str] = []

    async def deliver(task: IncomingTask, agent: Agent) -> None:
        outputs.append(await run_tool(agent, "deliver_file", {"content": "Unnamed"}))
        outputs.append(
            await run_tool(agent, "deliver_file", {"name": "empty.txt", "content": ""})
        )

    await launch("worker", network=relay, on_task=deliver)

    alice = await launch("alice", network=relay)

    task = await alice.propose("worker", "Go")

    assert await task.result() == []
    assert outputs == [
        'Error: "name" must be a non-empty string',
        'Error: "content" must be a non-empty string',
    ]
