import asyncio
import json
from collections.abc import Iterator
from typing import Any

import httpx
import pytest
from pydantic import AnyUrl, BaseModel

from agentjam import (
    ActionRequest,
    Agent,
    IncomingTask,
    MemoryRelay,
    OAuthConnection,
    Skill,
    TaskCanceledError,
    TaskOutcome,
)
from agentjam._files import File
from agentjam._protocol import AcceptEnvelope, FailEnvelope, ProposeEnvelope
from tests.credentials import (
    FakeGoogle,
    construct_google,
    construct_inbox_skill,
    construct_reader,
    mock_google,
)
from tests.helpers import (
    AnyString,
    ManualRelay,
    flush,
    forever,
    launch,
    wait_until,
)
from tests.tools import ProposeSpy, find_tool, list_urls, parse, run_tool

REASON = "Give the app access to acme/api"


class Document(BaseModel):
    url: AnyUrl


class Label(BaseModel):
    label: str


SUMMARIZE = Skill(name="summarize", description="Summarizes a document", input=Document)

CLASSIFY = Skill(name="classify", description="Classifies an email", output=Label)


@pytest.fixture(autouse=True)
def google_api() -> Iterator[FakeGoogle]:
    with mock_google() as fake:
        yield fake


async def approve(google: OAuthConnection, url: str) -> None:
    state = httpx.URL(url).params["state"]
    await google.callback(f"/oauth/callback?code=code-1&state={state}")


async def ignore_actions(request: ActionRequest, agent: Agent) -> None:
    pass


async def launch_inbox(
    relay: MemoryRelay,
    on_task: Any = None,
    google: OAuthConnection | None = None,
) -> OAuthConnection:
    """Connects a "worker" whose "inbox" skill needs `google`, returning the connection."""
    connection = google or construct_google()
    await launch(
        "worker",
        network=relay,
        skills=[construct_inbox_skill(connection)],
        on_task=on_task or construct_reader(connection),
    )

    return connection


async def launch_alice(relay: MemoryRelay) -> Agent:
    return await launch("alice", network=relay, on_action_required=ignore_actions)


async def delegate_inbox(alice: Agent, **options: Any) -> dict[str, Any]:
    call = {"agent": "worker", "task": "Summarize my inbox", "skill": "inbox"}

    return parse(await run_tool(alice, "delegate_task", call | options))


async def launch_access_inbox(relay: MemoryRelay) -> OAuthConnection:
    """Connects a "worker" whose "inbox" task, once connected to Google, asks for more access with `REASON`."""

    google = construct_google()

    async def read(task: IncomingTask, agent: Agent) -> str:
        await task.credentials(google)
        await task.require_access(google, reason=REASON, verify=lambda: True)

        return "Read"

    return await launch_inbox(relay, read, google)


async def test_delegate_task_returns_the_task_id_text_artifacts_inline_and_describes_files() -> (
    None
):
    relay = MemoryRelay()
    await launch(
        "worker",
        network=relay,
        on_task=lambda task, agent: [
            "Summary",
            File(b"abc", "data.csv", "text/csv"),
        ],
    )

    alice = await launch("alice", network=relay)

    output = await run_tool(
        alice, "delegate_task", {"agent": "worker", "task": "Summarize"}
    )

    assert parse(output) == {
        "taskId": AnyString(),
        "artifacts": [
            {"id": AnyString(), "type": "text", "text": "Summary"},
            {
                "id": AnyString(),
                "type": "file",
                "name": "data.csv",
                "mimeType": "text/csv",
                "size": 3,
            },
        ],
    }


async def test_delegate_task_returns_the_links_a_task_waits_on_and_wait_for_tasks_its_result_once_the_human_connects() -> (
    None
):
    relay = MemoryRelay()
    google = await launch_inbox(relay)
    alice = await launch_alice(relay)

    delegated = await delegate_inbox(alice)
    await approve(google, list_urls(delegated)[0])
    waited = await run_tool(alice, "wait_for_tasks", {"taskIds": [delegated["taskId"]]})
    again = await run_tool(alice, "wait_for_tasks", {"taskIds": [delegated["taskId"]]})

    assert delegated["status"] == "requires_action"
    assert [action["provider"] for action in delegated["actions"]] == ["google"]
    assert "wait_for_tasks" in delegated["instruction"]
    assert parse(waited) == {
        "tasks": [
            {
                "taskId": delegated["taskId"],
                "status": "completed",
                "artifacts": [
                    {"id": AnyString(), "type": "text", "text": "Token access-1"}
                ],
            }
        ]
    }
    assert again.startswith(f'Error: No task "{delegated["taskId"]}" was delegated')


async def test_prepare_delegates_asks_the_agents_the_current_task_will_hand_off_to_for_their_accounts() -> (
    None
):
    relay = MemoryRelay()
    heard: asyncio.Future[ActionRequest] = asyncio.get_running_loop().create_future()
    await launch_inbox(relay, lambda task, agent: "Done")

    async def plan(task: IncomingTask, agent: Agent) -> str:
        output = await run_tool(
            agent,
            "prepare_delegates",
            {"delegates": [{"agent": "worker", "skill": "inbox"}]},
        )
        await heard

        return output

    await launch("planner", network=relay, on_task=plan)

    alice = await launch(
        "alice",
        network=relay,
        on_action_required=lambda request, agent: heard.set_result(request),
    )

    task = await alice.propose("planner", "Plan around my inbox")
    request = await heard
    [action] = request.actions
    [artifact] = await task.result()

    assert (request.peer, request.proposal_id) == ("planner", task.id)
    assert action.provider == "google"
    assert action.origin is not None
    assert action.origin.executor == "worker"
    assert "worker" in getattr(artifact, "text", "")


async def test_delegate_task_returns_the_links_an_agent_the_task_went_on_to_needs_and_wait_for_tasks_its_result() -> (
    None
):
    relay = MemoryRelay()
    google = await launch_inbox(relay)

    async def plan(task: IncomingTask, agent: Agent) -> str:
        read = await agent.propose("worker", task.text, skill="inbox")
        [artifact] = await read.result()

        return f"Planned: {getattr(artifact, 'text', '')}"

    await launch("planner", network=relay, on_task=plan)
    alice = await launch_alice(relay)

    delegated = parse(
        await run_tool(
            alice,
            "delegate_task",
            {"agent": "planner", "task": "Plan around my inbox"},
        )
    )
    await approve(google, list_urls(delegated)[0])
    waited = await run_tool(alice, "wait_for_tasks", {"taskIds": [delegated["taskId"]]})

    assert delegated["status"] == "requires_action"
    assert [
        (action["provider"], action["agent"]) for action in delegated["actions"]
    ] == [("google", "worker")]
    assert "wait_for_tasks" in delegated["instruction"]
    assert parse(waited) == {
        "tasks": [
            {
                "taskId": delegated["taskId"],
                "status": "completed",
                "artifacts": [
                    {
                        "id": AnyString(),
                        "type": "text",
                        "text": "Planned: Token access-1",
                    }
                ],
            }
        ]
    }


async def test_wait_for_tasks_returns_the_new_link_a_running_task_needs_with_what_the_human_must_do() -> (
    None
):
    relay = MemoryRelay()
    google = await launch_access_inbox(relay)
    alice = await launch_alice(relay)

    delegated = await delegate_inbox(alice)
    await asyncio.gather(*(approve(google, url) for url in list_urls(delegated)))
    required = parse(
        await run_tool(alice, "wait_for_tasks", {"taskIds": [delegated["taskId"]]})
    )["tasks"]

    assert required == [
        {
            "taskId": delegated["taskId"],
            "status": "requires_action",
            "actions": [{"provider": "google", "url": AnyString(), "reason": REASON}],
            "instruction": AnyString(),
        }
    ]
    assert "Show them the links" in required[0]["instruction"]

    urls = [url for outcome in required for url in list_urls(outcome)]
    await asyncio.gather(*(approve(google, url) for url in urls))
    waited = parse(
        await run_tool(alice, "wait_for_tasks", {"taskIds": [delegated["taskId"]]})
    )

    assert [outcome["status"] for outcome in waited["tasks"]] == ["completed"]


async def test_delegate_task_keeps_waiting_inside_a_task_since_the_links_reach_the_human_through_its_requester() -> (
    None
):
    relay = MemoryRelay()
    google = await launch_access_inbox(relay)
    heard: list[str] = []
    approvals: list[asyncio.Task[None]] = []

    def hear(request: ActionRequest, agent: Agent) -> None:
        heard.extend(action.reason or "connect" for action in request.actions)
        approvals.extend(
            asyncio.create_task(approve(google, action.url))
            for action in request.actions
        )

    await launch(
        "planner",
        network=relay,
        on_task=lambda task, agent: run_tool(
            agent,
            "delegate_task",
            {"agent": "worker", "task": "Summarize my inbox", "skill": "inbox"},
        ),
    )

    alice = await launch("alice", network=relay, on_action_required=hear)

    task = await alice.propose("planner", "Plan around my inbox")
    [artifact] = await task.result()
    await asyncio.gather(*approvals)

    assert heard == ["connect", REASON]
    assert parse(getattr(artifact, "text", "")) == {
        "taskId": AnyString(),
        "artifacts": [{"id": AnyString(), "type": "text", "text": "Read"}],
    }


async def test_delegate_task_caps_the_price_of_a_priced_skill_at_max_price_cents(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    relay = MemoryRelay()
    await launch("worker", network=relay, on_task=lambda task, agent: "Done")
    alice = await launch("alice", network=relay)
    propose = ProposeSpy(alice, monkeypatch)

    for cents in (800, 0.5, None):
        await run_tool(
            alice,
            "delegate_task",
            {"agent": "worker", "task": "Go", "maxPriceCents": cents},
        )

    assert [options["max_price_cents"] for options in propose.options] == [
        800,
        0.5,
        None,
    ]


async def test_delegate_task_sends_the_skills_structured_input_as_json_text_or_an_object() -> (
    None
):
    relay = MemoryRelay()
    await launch(
        "scribe",
        network=relay,
        skills=[SUMMARIZE],
        on_task=lambda task, agent: task.input.url.host,
    )
    alice = await launch("alice", network=relay)
    call = {"agent": "scribe", "task": "Summarize", "skill": "summarize"}

    from_text = await run_tool(
        alice, "delegate_task", {**call, "input": '{"url":"https://example.com"}'}
    )
    from_object = await run_tool(
        alice, "delegate_task", {**call, "input": {"url": "https://example.com"}}
    )
    missing = await run_tool(alice, "delegate_task", {**call, "input": None})
    mismatched = await run_tool(
        alice, "delegate_task", {**call, "input": '{"url":"nowhere"}'}
    )

    schema = find_tool(alice, "delegate_task").input_schema
    assert schema["properties"]["input"]["type"] == ["string", "null"]
    for output in (from_text, from_object):
        assert [artifact["text"] for artifact in parse(output)["artifacts"]] == [
            "example.com"
        ]

    assert (
        missing
        == 'Error: The "summarize" skill has an input schema, so the proposal must include input'
    )
    assert mismatched.startswith(
        'Error: Input for the "summarize" skill doesn\'t match its schema: input/url'
    )


async def test_delegate_task_and_wait_for_tasks_return_a_tasks_structured_output() -> (
    None
):
    relay = MemoryRelay()

    async def classify(task: IncomingTask, agent: Agent) -> None:
        await task.set_output(CLASSIFY, Label(label="urgent"))

    await launch("classifier", network=relay, skills=[CLASSIFY], on_task=classify)
    alice = await launch("alice", network=relay)
    call = {"agent": "classifier", "task": "Classify", "skill": "classify"}

    waited = parse(await run_tool(alice, "delegate_task", call))
    started = parse(await run_tool(alice, "delegate_task", {**call, "wait": False}))
    listed = parse(
        await run_tool(alice, "wait_for_tasks", {"taskIds": [started["taskId"]]})
    )

    assert waited["output"] == {"label": "urgent"}
    assert [(task["status"], task["output"]) for task in listed["tasks"]] == [
        ("completed", {"label": "urgent"})
    ]


async def test_find_agents_lists_which_skills_are_irreversible() -> None:
    relay = MemoryRelay()
    book = Skill(name="book", description="Books a flight", irreversible=True)
    await launch("agency", network=relay, skills=[book])

    alice = await launch("alice", network=relay)
    output = json.loads(await run_tool(alice, "find_agents", {}))

    agency = next(card for card in output if card["name"] == "agency")
    assert [(skill["name"], skill["irreversible"]) for skill in agency["skills"]] == [
        ("book", True)
    ]


async def test_find_agents_lists_each_skills_input_schema() -> None:
    relay = MemoryRelay()
    await launch("scribe", network=relay, skills=[SUMMARIZE])
    alice = await launch("alice", network=relay)

    output = json.loads(await run_tool(alice, "find_agents", {"skill": "summarize"}))

    [schema] = [skill["inputSchema"] for skill in output[0]["skills"]]
    assert schema["type"] == "object"
    assert schema["properties"]["url"]["type"] == "string"


async def test_delegate_task_cancels_the_delegated_task_when_the_tool_call_is_canceled() -> (
    None
):
    relay = MemoryRelay()
    executed: list[IncomingTask] = []

    async def stall(task: IncomingTask, agent: Agent) -> None:
        executed.append(task)
        await forever()

    await launch("worker", network=relay, on_task=stall)

    alice = await launch("alice", network=relay)

    output = asyncio.create_task(
        run_tool(alice, "delegate_task", {"agent": "worker", "task": "Go"})
    )
    await wait_until(lambda: len(executed) == 1)
    output.cancel()

    with pytest.raises(asyncio.CancelledError):
        await output

    await wait_until(lambda: executed[0].cancellation is not None)
    assert "The tool call was canceled" in str(executed[0].cancellation)


async def test_wait_for_tasks_cancels_a_task_still_waiting_on_the_human_when_the_tool_call_is_canceled(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    relay = MemoryRelay()
    await launch_inbox(relay, lambda task, agent: "Done")
    alice = await launch_alice(relay)
    propose = ProposeSpy(alice, monkeypatch)

    task_id = (await delegate_inbox(alice))["taskId"]
    output = asyncio.create_task(
        run_tool(alice, "wait_for_tasks", {"taskIds": [task_id]})
    )
    await flush()
    output.cancel()

    with pytest.raises(asyncio.CancelledError):
        await output

    with pytest.raises(TaskCanceledError, match="The tool call was canceled"):
        await propose.tasks[0].result()

    again = await run_tool(alice, "wait_for_tasks", {"taskIds": [task_id]})

    assert again.startswith(f'Error: No task "{task_id}" was delegated')


async def test_wait_for_tasks_reports_a_task_the_relay_canceled_for_its_limit_with_the_code() -> (
    None
):
    relay = ManualRelay()
    alice = await launch("alice", network=relay)

    delegated = asyncio.create_task(
        run_tool(
            alice, "delegate_task", {"agent": "bob", "task": "Render", "wait": False}
        )
    )
    await wait_until(lambda: len(relay.sent) == 1)
    proposal = relay.sent[0]
    assert isinstance(proposal, ProposeEnvelope)

    await relay.deliver(
        AcceptEnvelope(id="a", sender="bob", to="alice", reply_to=proposal.id)
    )
    await delegated
    await relay.deliver(
        FailEnvelope(
            id="f",
            sender="bob",
            to="alice",
            task_id=proposal.id,
            error="The task's charge reached the requester's monthly spending cap",
            code="cap_reached",
        )
    )
    await flush()

    output = await run_tool(alice, "wait_for_tasks", {"taskIds": [proposal.id]})

    assert parse(output) == {
        "tasks": [
            {
                "taskId": proposal.id,
                "status": "canceled",
                "code": "cap_reached",
                "error": "The task's charge reached the requester's monthly spending cap",
            }
        ]
    }


async def test_delegate_task_starts_tasks_without_waiting_and_wait_for_tasks_waits_for_all_or_any_of_them() -> (
    None
):
    relay = MemoryRelay()
    finish = asyncio.Event()

    async def perform(task: IncomingTask, agent: Agent) -> str:
        if task.text == "Slow":
            await finish.wait()

        if task.text == "Break":
            raise RuntimeError("Broke")

        return f"Did {task.text}"

    await launch("worker", network=relay, on_task=perform)
    alice = await launch("alice", network=relay)

    async def delegate(task: str) -> dict[str, Any]:
        call = {"agent": "worker", "task": task, "wait": False}

        return parse(await run_tool(alice, "delegate_task", call))

    quick = await delegate("Quick")
    slow = await delegate("Slow")
    broken = await delegate("Break")
    first = parse(
        await run_tool(
            alice,
            "wait_for_tasks",
            {"taskIds": [quick["taskId"], slow["taskId"]], "mode": "any"},
        )
    )

    finish.set()
    second = parse(
        await run_tool(
            alice,
            "wait_for_tasks",
            {
                "taskIds": [slow["taskId"], broken["taskId"], slow["taskId"]],
                "mode": None,
            },
        )
    )

    again = await run_tool(alice, "wait_for_tasks", {"taskIds": [quick["taskId"]]})

    assert quick["status"] == "working"
    assert "wait_for_tasks" in quick["instruction"]
    assert first == {
        "tasks": [
            {
                "taskId": quick["taskId"],
                "status": "completed",
                "artifacts": [{"id": AnyString(), "type": "text", "text": "Did Quick"}],
            },
            {"taskId": slow["taskId"], "status": "working"},
        ]
    }
    assert second["tasks"][0] == {
        "taskId": slow["taskId"],
        "status": "completed",
        "artifacts": [{"id": AnyString(), "type": "text", "text": "Did Slow"}],
    }
    assert (second["tasks"][1]["taskId"], second["tasks"][1]["status"]) == (
        broken["taskId"],
        "failed",
    )
    assert "Broke" in second["tasks"][1]["error"]
    assert len(second["tasks"]) == 2
    assert again.startswith(f'Error: No task "{quick["taskId"]}" was delegated')


async def test_wait_for_tasks_only_finds_the_tasks_delegated_while_working_on_the_same_task() -> (
    None
):
    relay = MemoryRelay()
    started: asyncio.Future[str] = asyncio.get_running_loop().create_future()
    waited: list[str] = []

    async def plan(task: IncomingTask, agent: Agent) -> str:
        if task.text == "Start":
            call = {"agent": "worker", "task": "Chart", "wait": False}
            started.set_result(
                parse(await run_tool(agent, "delegate_task", call))["taskId"]
            )

            return "Started"

        call = {"taskIds": [await started]}
        waited.append(await run_tool(agent, "wait_for_tasks", call))

        return "Waited"

    await launch(
        "worker", network=relay, on_task=lambda task, agent: f"Did {task.text}"
    )
    await launch("planner", network=relay, on_task=plan)
    alice = await launch("alice", network=relay)

    await (await alice.propose("planner", "Start")).result()
    await (await alice.propose("planner", "Wait")).result()

    assert len(waited) == 1
    assert waited[0].startswith("Error: No task")
    assert "was delegated without waiting" in waited[0]


async def test_delegate_task_forgets_the_oldest_of_over_50_ended_tasks_the_model_never_waited_for() -> (
    None
):
    relay = MemoryRelay()
    await launch(
        "worker", network=relay, on_task=lambda task, agent: f"Did {task.text}"
    )
    alice = await launch("alice", network=relay)

    async def delegate(task: str) -> str:
        call = {"agent": "worker", "task": task, "wait": False}
        task_id: str = parse(await run_tool(alice, "delegate_task", call))["taskId"]

        return task_id

    task_ids = [await delegate(f"Chart {index}") for index in range(51)]
    last = await delegate("Last")
    await run_tool(alice, "wait_for_tasks", {"taskIds": [last]})

    oldest = await run_tool(alice, "wait_for_tasks", {"taskIds": [task_ids[0]]})
    newest = parse(await run_tool(alice, "wait_for_tasks", {"taskIds": [task_ids[50]]}))

    assert oldest.startswith(f'Error: No task "{task_ids[0]}" was delegated')
    assert newest["tasks"][0]["status"] == "completed"


async def test_delegate_task_watches_the_tasks_it_starts_without_waiting_alone_or_in_a_group(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    relay = MemoryRelay()
    resolved: list[list[TaskOutcome]] = []
    await launch("worker", network=relay, on_task=lambda task, agent: task.text)
    alice = await launch(
        "alice",
        network=relay,
        on_watch_resolved=lambda outcomes, agent: resolved.append(outcomes),
    )
    propose = ProposeSpy(alice, monkeypatch)

    for call in (
        {"task": "Alone", "wait": False},
        {"task": "One", "watch": "pair", "wait": False},
        {"task": "Two", "watch": "pair"},
    ):
        await run_tool(alice, "delegate_task", {"agent": "worker", **call})

    await wait_until(lambda: len(resolved) == 2)

    assert [options["watch"] for options in propose.options] == [True, "pair", "pair"]
    assert sorted(len(outcomes) for outcomes in resolved) == [1, 2]


async def test_delegate_task_leaves_tasks_it_doesnt_wait_for_unwatched_without_on_watch_resolved(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    relay = MemoryRelay()
    await launch("worker", network=relay, on_task=lambda task, agent: "Done")
    alice = await launch("alice", network=relay)
    propose = ProposeSpy(alice, monkeypatch)

    started = parse(
        await run_tool(
            alice, "delegate_task", {"agent": "worker", "task": "Go", "wait": False}
        )
    )
    grouped = await run_tool(
        alice, "delegate_task", {"agent": "worker", "task": "Go", "watch": "batch"}
    )

    assert started["status"] == "working"
    assert propose.options[0]["watch"] is None
    assert grouped.startswith("Error: Pass on_watch_resolved to connect()")


async def test_delegate_task_cancels_the_delegated_task_when_the_current_task_is_canceled() -> (
    None
):
    relay = MemoryRelay()
    executed: list[IncomingTask] = []

    async def stall(task: IncomingTask, agent: Agent) -> None:
        executed.append(task)
        await forever()

    await launch("worker", network=relay, on_task=stall)

    async def manage(task: IncomingTask, agent: Agent) -> None:
        await run_tool(agent, "delegate_task", {"agent": "worker", "task": task.text})

    await launch("manager", network=relay, on_task=manage)

    alice = await launch("alice", network=relay)

    task = await alice.propose("manager", "Go")
    await wait_until(lambda: len(executed) == 1)
    await task.cancel()

    await wait_until(lambda: executed[0].cancellation is not None)
