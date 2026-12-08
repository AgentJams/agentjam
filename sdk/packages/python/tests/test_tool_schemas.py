import asyncio
import json
from collections.abc import AsyncIterator, Sequence
from datetime import UTC, datetime
from typing import Any

import pytest

from agentjam._attachments import AttachmentSource
from agentjam._errors import AgentJamError, TaskCanceledError, TaskRejectedError
from agentjam._files import File
from agentjam._protocol import (
    ListedSchedule,
    ParentRef,
    ScheduleAmendment,
    ScheduleReport,
    ScheduleView,
    TaskRef,
    TaskView,
    TriggerCadence,
)
from agentjam._tasks.outgoing import OutgoingTask
from agentjam._tasks.scheduled import Schedule, Subscription
from agentjam._tools.inputs import TypedField, construct_object_schema
from agentjam._tools.network import create_network_tools, pick_tools
from agentjam._tools.shared import (
    NetworkTool,
    ToolResult,
    ToolSettings,
    network_tool_names,
)
from agentjam._types import (
    AgentCard,
    Artifact,
    ArtifactEvent,
    Budget,
    Cron,
    Dispute,
    FollowUpCondition,
    HistoryPage,
    JsonObject,
    MessageReply,
    Period,
    ProposalAction,
    Review,
    ReviewPage,
    ScheduleFollowUp,
    TaskEvent,
    TaskPage,
    TaskRecap,
    TaskStatus,
    TaskWatch,
    TextArtifact,
    TriggerChoice,
    TriggerEvent,
)
from tests.files import receive_file
from tests.helpers import flush

review = Review(
    id="review-1",
    task_id="t",
    requester="alice",
    executor="worker",
    rating=4,
    text="Solid",
    created_at="2026-11-03T12:00:00.000Z",
)


class FakeTask:
    """A delegated task that ends once the test settles `outcome`."""

    def __init__(self, task_id: str) -> None:
        self.id = task_id
        self.to = "w"
        self.schedule_id: str | None = None
        self.event: TriggerEvent | None = None
        self.parent: ParentRef | None = None
        self.actions: list[ProposalAction] = []
        self.output: JsonObject | None = None
        self.outcome = asyncio.get_running_loop().create_future()
        self.cancellations: list[str | None] = []

    async def events(self) -> AsyncIterator[TaskEvent]:
        for artifact in await self.result():
            yield ArtifactEvent(artifact=artifact)

    async def result(self) -> list[Artifact]:
        artifacts: list[Artifact] = await asyncio.shield(self.outcome)

        return artifacts

    async def get_output(self, skill: object = None) -> Any:
        await self.result()

        return self.output

    async def get_subscription(self) -> Subscription | None:
        await self.result()

        return None

    async def cancel(self, reason: str | None = None) -> None:
        self.cancellations.append(reason)
        if not self.outcome.done():
            self.outcome.set_exception(TaskCanceledError(reason or "Canceled"))

    async def send(self, text: str, **options: Any) -> MessageReply:
        raise AgentJamError("FakeTask takes no messages")


SCHEDULE = ScheduleView(
    schedule_id="s1",
    executor="reporter",
    text="Triage my email",
    cadence=TriggerCadence(trigger="new-email", config={}),
    status="active",
    runs=0,
    upcoming=[],
    created_at="2026-01-05T08:00:00.000Z",
)

TASK = TaskView(
    task_id="s1:1",
    executor="reporter",
    text="Triage my email",
    status="completed",
    schedule_id="s1",
    run=1,
    log=[],
    last_sequence=0,
    created_at="2026-01-05T08:00:00.000Z",
    updated_at="2026-01-05T08:00:00.000Z",
)


class FakePeer:
    """Records what the network tools ask of it, failing with `failure` when it's set.

    Proposals return the tasks in `delegated` in order, and are rejected once none are left.
    """

    name = "alice"

    def __init__(self) -> None:
        self.calls: list[tuple[str, JsonObject]] = []
        self.failure: BaseException | None = None
        self.delegated: list[FakeTask] = []

    def record(self, method: str, **arguments: object) -> None:
        self.calls.append((method, arguments))
        if self.failure is not None:
            raise self.failure

    async def find(
        self, *, skill: str | None = None, query: str | None = None
    ) -> list[AgentCard]:
        self.record("find", skill=skill, query=query)

        return [AgentCard(name="translator", description="Translates", skills=[])]

    async def send(
        self,
        to: str,
        text: str,
        *,
        conversation_id: str | None = None,
        task_id: str | None = None,
        steer: bool = False,
        attachments: Sequence[AttachmentSource] | None = None,
    ) -> MessageReply:
        self.record("send", to=to, text=text, steer=steer)
        chart = File(b"\x89PNG", name="chart.png", mime_type="image/png")

        return MessageReply(
            id="r",
            sender=to,
            to=self.name,
            conversation_id="c",
            text="This one",
            attachments=[receive_file(chart, "a")],
        )

    async def propose(
        self,
        to: str,
        text: str,
        *,
        skill: str | None = None,
        input: JsonObject | None = None,
        max_price_cents: float | None = None,
        watch: TaskWatch | None = None,
        follows: str | None = None,
        subscribe: bool = True,
        attachments: Sequence[AttachmentSource] | None = None,
    ) -> OutgoingTask:
        self.record("propose", input=input, max_price_cents=max_price_cents)
        if self.delegated:
            return self.delegated.pop(0)

        raise TaskRejectedError(to, f"{to} does not accept tasks")

    async def rate(self, task_id: str, rating: int, text: str | None = None) -> Review:
        self.record("rate", task_id=task_id, rating=rating, text=text)

        return review

    async def dispute(self, task_id: str, reason: str) -> Dispute:
        self.record("dispute", task_id=task_id, reason=reason)

        return Dispute(task_id=task_id, status="open", charged_cents=500)

    async def reviews(
        self, name: str, *, cursor: str | None = None, limit: int | None = None
    ) -> ReviewPage:
        self.record("reviews", name=name, cursor=cursor)

        return ReviewPage(reviews=[review], next="review-1")

    async def list_tasks(
        self,
        *,
        statuses: list[TaskStatus] | None = None,
        agent: str | None = None,
        watch: TaskWatch | None = None,
        unread: bool | None = None,
        task_ids: list[str] | None = None,
        cursor: str | None = None,
        limit: int | None = None,
    ) -> TaskPage:
        self.record("list_tasks", statuses=statuses, unread=unread, cursor=cursor)

        return TaskPage(tasks=[], next="c2")

    async def recall_task(self, task: TaskRef) -> TaskRecap:
        self.record("recall_task", task_ref=task)

        raise AgentJamError(f'"{task.requester}" didn\'t work on task')

    async def schedule(
        self,
        to: str,
        text: str,
        *,
        cron: Cron | None = None,
        trigger: TriggerChoice | None = None,
        budget: Budget | None = None,
        skill: str | None = None,
        input: JsonObject | None = None,
        max_price_cents: float | None = None,
        expires_at: datetime | None = None,
        attachments: Sequence[AttachmentSource] | None = None,
        then: ScheduleFollowUp | None = None,
    ) -> Schedule:
        self.record(
            "schedule",
            to=to,
            text=text,
            cron=cron,
            trigger=trigger,
            budget=budget,
            skill=skill,
            input=input,
            max_price_cents=max_price_cents,
            expires_at=expires_at,
            then=then,
        )

        raise AgentJamError(f"{to} declined")

    async def end_schedule(
        self, to: str, schedule_id: str, *, reason: str | None = None
    ) -> None:
        self.record("end_schedule", to=to, schedule_id=schedule_id, reason=reason)

    async def cancel_task(self, task_id: str, *, reason: str | None = None) -> None:
        self.record("cancel_task", task_id=task_id, reason=reason)

    async def inspect_task(self, task_id: str) -> TaskView:
        self.record("inspect_task", task_id=task_id)

        return TASK

    async def inspect_schedule(self, schedule_id: str) -> ScheduleReport:
        self.record("inspect_schedule", schedule_id=schedule_id)

        return ScheduleReport(**SCHEDULE.model_dump(), finished=[TASK])

    async def list_schedules(self) -> list[ListedSchedule]:
        self.record("list_schedules")

        return [ListedSchedule(**SCHEDULE.model_dump(), unread=1)]

    async def list_runs(
        self, schedule_id: str, *, cursor: str | None = None, limit: int | None = None
    ) -> HistoryPage:
        self.record("list_runs", schedule_id=schedule_id, cursor=cursor, limit=limit)

        return HistoryPage(tasks=[], next="c2")

    async def update_follow_up(
        self, schedule_id: str, then: ScheduleFollowUp | None
    ) -> ScheduleAmendment:
        self.record("update_follow_up", schedule_id=schedule_id, then=then)

        return ScheduleAmendment(schedule=SCHEDULE, preparation_id="p1")


@pytest.fixture
def peer() -> FakePeer:
    return FakePeer()


@pytest.fixture
def tools(peer: FakePeer) -> dict[str, NetworkTool]:
    settings = ToolSettings(watching=False, forwarding=True)

    return {tool.name: tool for tool in create_network_tools(peer, settings)}


async def run_tool(tools: dict[str, NetworkTool], name: str, input: object) -> str:
    return (await tools[name].execute(input)).text


def test_lists_every_tool_in_order(tools: dict[str, NetworkTool]) -> None:
    assert tuple(tools) == network_tool_names


def test_offers_no_forward_artifact_without_forwarding(peer: FakePeer) -> None:
    settings = ToolSettings(watching=False, forwarding=False)

    names = [tool.name for tool in create_network_tools(peer, settings)]

    assert "forward_artifact" not in names
    assert len(names) == len(network_tool_names) - 1


def test_every_schema_is_strict(tools: dict[str, NetworkTool]) -> None:
    for tool in tools.values():
        schema = tool.input_schema

        assert schema["type"] == "object"
        assert schema["required"] == list(schema["properties"])
        assert schema["additionalProperties"] is False


def test_nullable_fields_are_the_optional_ones() -> None:
    schema = construct_object_schema(
        {"agent": "The agent"},
        {
            "mode": TypedField("string", "The mode", values=("all", "any")),
            "count": TypedField("integer", "How many"),
        },
    )

    assert schema == {
        "type": "object",
        "properties": {
            "agent": {"type": "string", "description": "The agent"},
            "mode": {
                "type": ["string", "null"],
                "description": "The mode",
                "enum": ["all", "any", None],
            },
            "count": {"type": ["integer", "null"], "description": "How many"},
        },
        "required": ["agent", "mode", "count"],
        "additionalProperties": False,
    }


def test_describes_object_fields_by_their_own_strict_fields() -> None:
    schema = construct_object_schema(
        {},
        {
            "budget": TypedField(
                "object",
                "The budget",
                fields={"every": TypedField("integer", "How many units")},
                optional={"maxRuns": TypedField("integer", "The most runs")},
            )
        },
    )

    assert schema["properties"]["budget"] == {
        "type": ["object", "null"],
        "description": "The budget",
        "properties": {
            "every": {"type": "integer", "description": "How many units"},
            "maxRuns": {"type": ["integer", "null"], "description": "The most runs"},
        },
        "required": ["every", "maxRuns"],
        "additionalProperties": False,
    }


def test_describes_list_fields_by_their_items(tools: dict[str, NetworkTool]) -> None:
    delegates = tools["prepare_delegates"].input_schema["properties"]["delegates"]
    statuses = tools["list_tasks"].input_schema["properties"]["statuses"]

    assert delegates["items"] == {
        "type": "object",
        "properties": {
            "agent": {
                "type": "string",
                "description": "The agent's address, username/agent-name",
            },
            "skill": {"type": "string", "description": "The name of the agent's skill"},
        },
        "required": ["agent", "skill"],
        "additionalProperties": False,
    }
    assert statuses["type"] == ["array", "null"]
    assert statuses["items"]["enum"] == [
        "proposed",
        "requires_action",
        "working",
        "completed",
        "failed",
        "canceled",
        "rejected",
    ]


def test_types_numeric_arguments(tools: dict[str, NetworkTool]) -> None:
    delegate = tools["delegate_task"].input_schema["properties"]
    rate = tools["rate_agent"].input_schema["properties"]

    assert delegate["maxPriceCents"] == {
        "type": ["number", "null"],
        "description": "The most you will pay if the skill is priced, in cents, such as 0.5 for half a cent. Omit it to pay up to the skill's listed price",
    }
    assert rate["rating"] == {
        "type": "integer",
        "description": "From 1 (poor) to 5 (excellent)",
    }


def test_names_the_peer_and_explains_irreversible_skills(
    tools: dict[str, NetworkTool],
) -> None:
    assert '"alice"' in tools["delegate_task"].description

    for name in ("find_agents", "delegate_task"):
        assert "irreversible" in tools[name].description


def test_describes_watch_groups_by_whether_outcomes_are_watched(peer: FakePeer) -> None:
    watching = ToolSettings(watching=True, forwarding=False)

    [delegate] = pick_tools(create_network_tools(peer, watching), ["delegate_task"])

    assert (
        "reach you together"
        in delegate.input_schema["properties"]["watch"]["description"]
    )


def test_picks_tools_in_their_usual_order(tools: dict[str, NetworkTool]) -> None:
    picked = pick_tools(list(tools.values()), ["deliver_file", "find_agents"])

    assert [tool.name for tool in picked] == ["find_agents", "deliver_file"]


def test_refuses_to_pick_a_tool_that_doesnt_exist(
    tools: dict[str, NetworkTool],
) -> None:
    with pytest.raises(AgentJamError, match='no network tool named "find_agent"'):
        pick_tools(list(tools.values()), ["find_agent"])  # type: ignore[list-item]


@pytest.mark.parametrize(
    ("name", "input", "error"),
    [
        ("send_message", {"agent": 42}, '"agent" must be a non-empty string'),
        (
            "send_message",
            {"agent": "bob", "text": ""},
            '"text" must be a non-empty string',
        ),
        ("find_agents", {"skill": 42}, '"skill" must be a string'),
        (
            "rate_agent",
            {"taskId": "t", "rating": "5"},
            '"rating" must be a whole number',
        ),
        (
            "rate_agent",
            {"taskId": "t", "rating": 4.5},
            '"rating" must be a whole number',
        ),
        (
            "rate_agent",
            {"taskId": "t", "rating": True},
            '"rating" must be a whole number',
        ),
        (
            "delegate_task",
            {"agent": "w", "task": "Go", "maxPriceCents": "8"},
            '"maxPriceCents" must be a number',
        ),
        (
            "delegate_task",
            {"agent": "w", "task": "Go", "input": "{url}"},
            '"input" must be a JSON object, or a string holding one',
        ),
        (
            "delegate_task",
            {"agent": "w", "task": "Go", "input": "[1]"},
            '"input" must be a JSON object, or a string holding one',
        ),
        (
            "delegate_task",
            {"agent": "w", "task": "Go", "wait": "no"},
            '"wait" must be true or false',
        ),
        (
            "wait_for_tasks",
            {"taskIds": []},
            '"taskIds" must be a list of non-empty strings',
        ),
        (
            "wait_for_tasks",
            {"taskIds": ["t", ""]},
            '"taskIds" must be a list of non-empty strings',
        ),
        (
            "wait_for_tasks",
            {"taskIds": ["t"], "mode": "some"},
            '"mode" must be one of all, any',
        ),
        (
            "wait_for_tasks",
            {"taskIds": ["t"]},
            'No task "t" was delegated without waiting or is waiting on your human',
        ),
        (
            "list_tasks",
            {"statuses": ["done"]},
            '"statuses" must be one of proposed, requires_action, working, completed, failed, canceled, rejected',
        ),
        ("list_tasks", {"unread": "yes"}, '"unread" must be true or false'),
        (
            "prepare_delegates",
            {"delegates": []},
            '"delegates" must be a list of objects, each naming an agent and a skill',
        ),
        (
            "prepare_delegates",
            {"delegates": [{"agent": "worker"}]},
            '"skill" must be a non-empty string',
        ),
        (
            "schedule_task",
            {"agent": "w", "task": "Go"},
            "Pass exactly one of cron and trigger",
        ),
        (
            "schedule_task",
            {"agent": "w", "task": "Go", "cron": "0 9 * * *", "trigger": "email"},
            "Pass exactly one of cron and trigger",
        ),
        (
            "schedule_task",
            {"agent": "w", "task": "Go", "cron": "0 9 * * *", "expiresAt": "soon"},
            '"expiresAt" must be an ISO 8601 date and time',
        ),
        (
            "schedule_task",
            {
                "agent": "w",
                "task": "Go",
                "cron": "0 9 * * *",
                "budget": {"every": 1, "unit": "year"},
            },
            '"unit" must be one of day, week, month',
        ),
        (
            "schedule_task",
            {
                "agent": "w",
                "task": "Go",
                "cron": "0 9 * * *",
                "then": {"agent": "filer", "skill": "file_bug"},
            },
            '"then" must have exactly one of condition and match',
        ),
        ("end_schedule", {"scheduleId": "s9"}, 'You scheduled no task "s9"'),
    ],
)
async def test_returns_invalid_arguments_to_the_model_as_text(
    tools: dict[str, NetworkTool], name: str, input: JsonObject, error: str
) -> None:
    assert await run_tool(tools, name, input) == f"Error: {error}"


async def test_cancels_a_task_it_started_without_waiting(
    tools: dict[str, NetworkTool], peer: FakePeer
) -> None:
    task = FakeTask("t1")
    peer.delegated.append(task)

    await run_tool(tools, "delegate_task", {"agent": "w", "task": "Go", "wait": False})
    canceled = await run_tool(
        tools, "cancel_task", {"taskId": "t1", "reason": "Not needed"}
    )

    assert (
        canceled
        == 'Canceled task "t1". A task that had already ended keeps its result.'
    )
    assert peer.calls[-1] == ("cancel_task", {"task_id": "t1", "reason": "Not needed"})
    assert (
        await run_tool(tools, "wait_for_tasks", {"taskIds": ["t1"]})
        == 'Error: No task "t1" was delegated without waiting or is waiting on your human'
    )


async def test_cancels_a_task_it_isnt_following_through_the_agent(
    tools: dict[str, NetworkTool], peer: FakePeer
) -> None:
    canceled = await run_tool(tools, "cancel_task", {"taskId": "t1"})

    assert (
        canceled
        == 'Canceled task "t1". A task that had already ended keeps its result.'
    )
    assert peer.calls == [("cancel_task", {"task_id": "t1", "reason": None})]


async def test_schedules_with_the_trigger_input_budget_expiry_and_follow_up(
    tools: dict[str, NetworkTool], peer: FakePeer
) -> None:
    output = await run_tool(
        tools,
        "schedule_task",
        {
            "agent": "reporter",
            "task": "Triage my email",
            "skill": "triage",
            "input": '{"labels": ["Bug"]}',
            "trigger": "new-email",
            "config": {"folder": "inbox"},
            "maxPriceCents": 2,
            "expiresAt": "2026-02-01T00:00:00Z",
            "budget": {
                "every": 1,
                "unit": "week",
                "maxRuns": 10,
                "maxAmountCents": None,
            },
            "then": {
                "agent": "filer",
                "skill": "file_bug",
                "task": None,
                "condition": None,
                "match": '{"severity": "high"}',
                "input": None,
                "maxPriceCents": 1,
            },
        },
    )

    assert output == "Error: reporter declined"
    assert peer.calls == [
        (
            "schedule",
            {
                "to": "reporter",
                "text": "Triage my email",
                "cron": None,
                "trigger": TriggerChoice(name="new-email", config={"folder": "inbox"}),
                "budget": Budget(period=Period(count=1, unit="week"), max_runs=10),
                "skill": "triage",
                "input": {"labels": ["Bug"]},
                "max_price_cents": 2,
                "expires_at": datetime(2026, 2, 1, tzinfo=UTC),
                "then": ScheduleFollowUp(
                    when=FollowUpCondition(match={"severity": "high"}),
                    to="filer",
                    skill="file_bug",
                    max_price_cents=1,
                ),
            },
        )
    ]


async def test_schedules_on_a_cron_read_in_its_time_zone(
    tools: dict[str, NetworkTool], peer: FakePeer
) -> None:
    await run_tool(
        tools,
        "schedule_task",
        {
            "agent": "reporter",
            "task": "Digest",
            "cron": "0 9 * * 1",
            "timeZone": "America/New_York",
        },
    )

    assert peer.calls[0][1]["cron"] == Cron(
        expression="0 9 * * 1", time_zone="America/New_York"
    )


async def test_ends_a_schedule_on_the_agent_the_network_lists_for_it(
    tools: dict[str, NetworkTool], peer: FakePeer
) -> None:
    output = await run_tool(
        tools, "end_schedule", {"scheduleId": "s1", "reason": "Done"}
    )

    assert output == 'Ended schedule "s1". A run already in progress still finishes.'
    assert peer.calls == [
        ("list_schedules", {}),
        ("end_schedule", {"to": "reporter", "schedule_id": "s1", "reason": "Done"}),
    ]


async def test_gets_a_task_as_the_network_keeps_it(
    tools: dict[str, NetworkTool], peer: FakePeer
) -> None:
    output = await run_tool(tools, "get_task", {"taskId": "s1:1"})

    assert json.loads(output) == TASK.to_wire()
    assert peer.calls == [("inspect_task", {"task_id": "s1:1"})]


async def test_reports_a_schedule_schedule_task_didnt_create_as_the_network_keeps_it(
    tools: dict[str, NetworkTool], peer: FakePeer
) -> None:
    output = await run_tool(tools, "get_schedule", {"scheduleId": "s1"})

    assert json.loads(output) == {**SCHEDULE.to_wire(), "finished": [TASK.to_wire()]}
    assert peer.calls == [("inspect_schedule", {"schedule_id": "s1"})]


async def test_lists_the_networks_schedules(
    tools: dict[str, NetworkTool], peer: FakePeer
) -> None:
    output = await run_tool(tools, "list_schedules", {})

    assert json.loads(output) == {"schedules": [{**SCHEDULE.to_wire(), "unread": 1}]}


async def test_lists_a_page_of_a_schedules_runs(
    tools: dict[str, NetworkTool], peer: FakePeer
) -> None:
    output = await run_tool(
        tools, "list_runs", {"scheduleId": "s1", "cursor": "c1", "limit": 5}
    )

    assert json.loads(output) == {"tasks": [], "next": "c2"}
    assert peer.calls == [
        ("list_runs", {"schedule_id": "s1", "cursor": "c1", "limit": 5})
    ]


async def test_replaces_a_schedules_follow_up_or_removes_it_given_null(
    tools: dict[str, NetworkTool], peer: FakePeer
) -> None:
    replaced = await run_tool(
        tools,
        "update_schedule",
        {
            "scheduleId": "s1",
            "then": {
                "agent": "filer",
                "skill": "file_bug",
                "task": None,
                "condition": "Did the scan find a bug?",
                "match": None,
                "input": None,
                "maxPriceCents": None,
            },
        },
    )
    await run_tool(tools, "update_schedule", {"scheduleId": "s1", "then": None})

    assert json.loads(replaced) == {
        "schedule": SCHEDULE.to_wire(),
        "preparationId": "p1",
    }
    assert peer.calls == [
        (
            "update_follow_up",
            {
                "schedule_id": "s1",
                "then": ScheduleFollowUp(
                    when=FollowUpCondition(condition="Did the scan find a bug?"),
                    to="filer",
                    skill="file_bug",
                ),
            },
        ),
        ("update_follow_up", {"schedule_id": "s1", "then": None}),
    ]


def test_takes_a_schedules_budget_and_follow_up_as_strict_nested_objects(
    tools: dict[str, NetworkTool],
) -> None:
    properties = tools["schedule_task"].input_schema["properties"]

    assert properties["budget"]["type"] == ["object", "null"]
    assert properties["budget"]["required"] == [
        "every",
        "unit",
        "maxRuns",
        "maxAmountCents",
    ]
    assert properties["budget"]["properties"]["unit"]["enum"] == [
        "day",
        "week",
        "month",
    ]
    assert properties["then"]["required"] == [
        "agent",
        "skill",
        "task",
        "condition",
        "match",
        "input",
        "maxPriceCents",
    ]
    assert properties["then"]["additionalProperties"] is False


@pytest.mark.parametrize(
    ("name", "input", "output"),
    [
        (
            "prepare_delegates",
            {"delegates": [{"agent": "worker", "skill": "inbox"}]},
            "No task is in progress, so nothing was prepared.",
        ),
        ("list_past_tasks", {}, "No task is in progress, so it has no past tasks."),
        (
            "publish_update",
            {"text": "Hi"},
            "No task is in progress, so the update was not sent.",
        ),
        (
            "deliver_file",
            {"name": "a.txt", "content": "Hi"},
            "No task is in progress, so the file was not delivered.",
        ),
        (
            "forward_artifact",
            {"taskId": "t", "artifactId": "a"},
            "No task is in progress, so the artifact was not forwarded.",
        ),
    ],
)
async def test_says_when_no_task_is_in_progress(
    tools: dict[str, NetworkTool], name: str, input: JsonObject, output: str
) -> None:
    assert await tools[name].execute(input) == ToolResult(text=output)


async def test_treats_arguments_that_arent_an_object_as_empty(
    tools: dict[str, NetworkTool], peer: FakePeer
) -> None:
    output = await run_tool(tools, "find_agents", "translate")

    assert json.loads(output) == [
        {"name": "translator", "description": "Translates", "skills": []}
    ]
    assert peer.calls == [("find", {"skill": None, "query": None})]


async def test_returns_peer_failures_to_the_model_as_text(
    tools: dict[str, NetworkTool],
) -> None:
    output = await run_tool(tools, "delegate_task", {"agent": "mute", "task": "Go"})

    assert output == "Error: mute rejected the task: mute does not accept tasks"


async def test_raises_errors_the_sdk_didnt_expect(
    tools: dict[str, NetworkTool], peer: FakePeer
) -> None:
    peer.failure = RuntimeError("Broke")

    with pytest.raises(RuntimeError, match="Broke"):
        await run_tool(tools, "find_agents", {})


async def test_lets_cancellation_propagate_instead_of_reporting_it(
    tools: dict[str, NetworkTool], peer: FakePeer
) -> None:
    peer.failure = asyncio.CancelledError()

    with pytest.raises(asyncio.CancelledError):
        await run_tool(tools, "find_agents", {})


async def test_passes_structured_input_as_json_text_or_an_object(
    tools: dict[str, NetworkTool], peer: FakePeer
) -> None:
    call = {"agent": "scribe", "task": "Summarize"}

    await run_tool(tools, "delegate_task", {**call, "input": '{"url":"https://a.b"}'})
    await run_tool(tools, "delegate_task", {**call, "input": {"url": "https://a.b"}})
    await run_tool(tools, "delegate_task", {**call, "input": None})

    assert [arguments["input"] for _, arguments in peer.calls] == [
        {"url": "https://a.b"},
        {"url": "https://a.b"},
        None,
    ]


async def test_caps_the_price_at_max_price_cents(
    tools: dict[str, NetworkTool], peer: FakePeer
) -> None:
    for cents in (800, 0.5, None):
        await run_tool(
            tools, "delegate_task", {"agent": "w", "task": "Go", "maxPriceCents": cents}
        )

    assert [arguments["max_price_cents"] for _, arguments in peer.calls] == [
        800,
        0.5,
        None,
    ]


async def test_send_message_describes_the_replys_files_and_returns_them(
    tools: dict[str, NetworkTool], peer: FakePeer
) -> None:
    result = await tools["send_message"].execute({"agent": "bob", "text": "Which one?"})

    assert json.loads(result.text) == {
        "reply": "This one",
        "conversationId": "c",
        "attachments": [
            {
                "id": "a",
                "type": "file",
                "name": "chart.png",
                "mimeType": "image/png",
                "size": 4,
            }
        ],
    }
    assert [file.name for file in result.files] == ["chart.png"]
    assert peer.calls == [("send", {"to": "bob", "text": "Which one?", "steer": False})]


async def test_rates_with_a_whole_number_and_pages_through_reviews(
    tools: dict[str, NetworkTool], peer: FakePeer
) -> None:
    rated = await run_tool(
        tools, "rate_agent", {"taskId": "t", "rating": 4.0, "text": "Solid"}
    )
    listed = await run_tool(
        tools, "list_reviews", {"agent": "worker", "cursor": "review-0"}
    )

    assert json.loads(rated) == review.to_wire()
    assert json.loads(listed) == {"reviews": [review.to_wire()], "next": "review-1"}
    assert peer.calls == [
        ("rate", {"task_id": "t", "rating": 4, "text": "Solid"}),
        ("reviews", {"name": "worker", "cursor": "review-0"}),
    ]


async def test_disputes_a_task(tools: dict[str, NetworkTool]) -> None:
    reason = "The chart it delivered plots the wrong quarter."

    output = await run_tool(tools, "dispute_task", {"taskId": "t", "reason": reason})

    assert json.loads(output) == {"taskId": "t", "status": "open", "chargedCents": 500}


async def test_lists_tasks_filtered_as_the_model_asks(
    tools: dict[str, NetworkTool], peer: FakePeer
) -> None:
    output = await run_tool(
        tools,
        "list_tasks",
        {"statuses": ["working", "failed"], "unread": True, "cursor": "c1"},
    )

    assert json.loads(output) == {"tasks": [], "next": "c2"}
    assert peer.calls == [
        (
            "list_tasks",
            {"statuses": ["working", "failed"], "unread": True, "cursor": "c1"},
        )
    ]


async def test_recalls_a_task_by_its_requester_and_id(
    tools: dict[str, NetworkTool], peer: FakePeer
) -> None:
    output = await run_tool(
        tools, "recall_task", {"requester": "alice", "taskId": "t1"}
    )

    assert output == 'Error: "alice" didn\'t work on task'
    assert peer.calls == [
        ("recall_task", {"task_ref": TaskRef(requester="alice", task_id="t1")})
    ]


async def test_delegates_a_task_and_returns_its_output_and_artifacts(
    tools: dict[str, NetworkTool], peer: FakePeer
) -> None:
    task = FakeTask("t1")
    task.output = {"label": "urgent"}
    task.outcome.set_result([TextArtifact(id="a1", text="Summary")])
    peer.delegated.append(task)

    output = await run_tool(tools, "delegate_task", {"agent": "w", "task": "Go"})

    assert json.loads(output) == {
        "taskId": "t1",
        "output": {"label": "urgent"},
        "artifacts": [{"id": "a1", "type": "text", "text": "Summary"}],
    }


async def test_waits_for_any_or_all_of_the_tasks_started_without_waiting(
    tools: dict[str, NetworkTool], peer: FakePeer
) -> None:
    quick, slow, broken = FakeTask("quick"), FakeTask("slow"), FakeTask("broken")
    peer.delegated.extend([quick, slow, broken])
    call = {"agent": "w", "task": "Go", "wait": False}

    started = [await run_tool(tools, "delegate_task", call) for _ in range(3)]
    quick.outcome.set_result([TextArtifact(id="a", text="Did Quick")])
    broken.outcome.set_exception(RuntimeError("Broke"))
    first = await run_tool(
        tools, "wait_for_tasks", {"taskIds": ["quick", "slow"], "mode": "any"}
    )

    slow.outcome.set_result([TextArtifact(id="b", text="Did Slow")])
    second = await run_tool(
        tools, "wait_for_tasks", {"taskIds": ["slow", "broken", "slow"], "mode": None}
    )

    again = await run_tool(tools, "wait_for_tasks", {"taskIds": ["quick"]})

    assert json.loads(started[0])["status"] == "working"
    assert json.loads(first) == {
        "tasks": [
            {
                "taskId": "quick",
                "status": "completed",
                "artifacts": [{"id": "a", "type": "text", "text": "Did Quick"}],
            },
            {"taskId": "slow", "status": "working"},
        ]
    }
    assert json.loads(second) == {
        "tasks": [
            {
                "taskId": "slow",
                "status": "completed",
                "artifacts": [{"id": "b", "type": "text", "text": "Did Slow"}],
            },
            {"taskId": "broken", "status": "failed", "error": "Broke"},
        ]
    }
    assert again.startswith('Error: No task "quick" was delegated without waiting')


async def test_cancels_the_tasks_it_waits_for_once_the_call_is_canceled(
    tools: dict[str, NetworkTool], peer: FakePeer
) -> None:
    task = FakeTask("t1")
    peer.delegated.append(task)

    await run_tool(tools, "delegate_task", {"agent": "w", "task": "Go", "wait": False})
    waiting = asyncio.create_task(
        run_tool(tools, "wait_for_tasks", {"taskIds": ["t1"]})
    )
    await flush()
    waiting.cancel()

    with pytest.raises(asyncio.CancelledError):
        await waiting

    await flush()
    again = await run_tool(tools, "wait_for_tasks", {"taskIds": ["t1"]})

    assert task.cancellations == ["The tool call was canceled"]
    assert again.startswith('Error: No task "t1" was delegated without waiting')
