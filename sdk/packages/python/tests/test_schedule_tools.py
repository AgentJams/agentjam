import asyncio
import json
from typing import Any
from unittest.mock import AsyncMock

from agentjam import (
    Agent,
    AgentJamError,
    ConnectOptions,
    Cron,
    CronCadence,
    DispatchedEvent,
    IncomingTask,
    ListedSchedule,
    MemoryRelay,
    Skill,
    Trigger,
    TriggerActivation,
)
from tests.helpers import ExtendedRelay, FakeClock, flush, launch

HOUR = 60 * 60.0

DAY = 24 * HOUR

MAILBOX = Trigger(
    description="Fires for each new email",
    config={"type": "object", "properties": {}},
    on_schedule_active=lambda schedule, context: TriggerActivation(
        event_keys=["mail:inbox"]
    ),
)

SKILLS = [
    Skill(name="digest", description="Writes a digest"),
    Skill(name="triage", description="Triages email", triggers={"new-email": MAILBOX}),
]


def report(task: IncomingTask, agent: Agent) -> str:
    return f"Report {task.id}"


def construct_listed(schedule_id: str, **fields: Any) -> ListedSchedule:
    defaults: dict[str, Any] = {
        "executor": "reporter",
        "text": "Daily digest",
        "cadence": CronCadence(expression="0 9 * * *", time_zone="UTC"),
        "status": "active",
        "runs": 0,
        "upcoming": [],
        "created_at": "2026-01-05T08:00:00.000Z",
        "unread": 0,
    }

    return ListedSchedule(schedule_id=schedule_id, **{**defaults, **fields})


def construct_overseeing(listed: list[ListedSchedule]) -> dict[str, AsyncMock]:
    """Returns the methods of a connection that keeps schedules, listing `listed` as they are when it's asked."""
    return {
        "inspect_task": AsyncMock(),
        "inspect_schedule": AsyncMock(),
        "list_schedules": AsyncMock(side_effect=lambda: listed),
        "list_runs": AsyncMock(),
        "update_follow_up": AsyncMock(),
    }


async def connect_requester(
    reporter: ConnectOptions | None = None,
    methods: dict[str, AsyncMock] | None = None,
) -> tuple[Agent, Agent]:
    """Connects a "reporter" that runs every task it's given, and an "alice" whose model uses the schedule tools.

    Alice's connection also answers with `methods`.
    """
    relay = MemoryRelay()
    options: ConnectOptions = {"on_task": report, "skills": SKILLS, **(reporter or {})}
    executor = await launch("reporter", network=relay, **options)
    requester = await launch("alice", network=ExtendedRelay(relay, **(methods or {})))

    return executor, requester


async def call_tool(agent: Agent, name: str, input: object) -> str:
    [tool] = [tool for tool in agent.tools if tool.name == name]

    return (await tool.execute(input)).text


async def call_json(agent: Agent, name: str, input: object) -> Any:
    return json.loads(await call_tool(agent, name, input))


async def schedule_daily(agent: Agent) -> str:
    scheduled = await call_json(
        agent,
        "schedule_task",
        {
            "agent": "reporter",
            "task": "Daily digest",
            "cron": "0 9 * * *",
            "timeZone": "UTC",
        },
    )
    schedule_id: str = scheduled["scheduleId"]

    return schedule_id


async def test_schedule_task_schedules_a_cron_task_and_says_when_it_runs_next(
    clock: FakeClock,
) -> None:
    _, requester = await connect_requester()

    scheduled = await call_json(
        requester,
        "schedule_task",
        {"agent": "reporter", "task": "Daily digest", "cron": "0 9 * * *"},
    )

    assert scheduled == {
        "scheduleId": scheduled["scheduleId"],
        "agent": "reporter",
        "status": "active",
        "cron": "0 9 * * *",
        "timeZone": "UTC",
        "nextRunAt": "2026-01-05T09:00:00.000Z",
        "runs": 0,
        "instruction": "The agent accepted the schedule. Check on its runs with get_schedule, and stop it with end_schedule.",
    }


async def test_get_schedule_returns_each_run_that_ended_since_the_last_check_once(
    clock: FakeClock,
) -> None:
    _, requester = await connect_requester()
    schedule_id = await schedule_daily(requester)

    await clock.advance(HOUR)
    await clock.advance(DAY)
    first = await call_json(requester, "get_schedule", {"scheduleId": schedule_id})
    second = await call_json(requester, "get_schedule", {"scheduleId": schedule_id})
    finished = first.pop("finished")

    assert first == {
        "scheduleId": schedule_id,
        "agent": "reporter",
        "status": "active",
        "cron": "0 9 * * *",
        "timeZone": "UTC",
        "nextRunAt": "2026-01-07T09:00:00.000Z",
        "runs": 2,
        "running": [],
        "followUps": [],
    }
    assert [
        (run["taskId"], run["status"], [each["text"] for each in run["artifacts"]])
        for run in finished
    ] == [
        (f"{schedule_id}:1", "completed", [f"Report {schedule_id}:1"]),
        (f"{schedule_id}:2", "completed", [f"Report {schedule_id}:2"]),
    ]
    assert (second["runs"], second["finished"], second["followUps"]) == (2, [], [])


async def test_get_schedule_lists_the_runs_still_working_and_why_runs_failed(
    clock: FakeClock,
) -> None:
    finish = asyncio.Event()
    runs = 0

    async def perform(task: IncomingTask, agent: Agent) -> str:
        nonlocal runs
        runs += 1
        if runs == 1:
            raise AgentJamError("The feed was down")

        await finish.wait()

        return "Done"

    _, requester = await connect_requester({"on_task": perform})
    schedule_id = await schedule_daily(requester)

    await clock.advance(HOUR)
    await clock.advance(DAY)
    checked = await call_json(requester, "get_schedule", {"scheduleId": schedule_id})
    finish.set()

    assert checked["running"] == [f"{schedule_id}:2"]
    assert checked["finished"] == [
        {
            "taskId": f"{schedule_id}:1",
            "status": "failed",
            "error": "The feed was down",
        }
    ]


async def test_cancel_task_stops_a_run_of_a_schedule_thats_still_working(
    clock: FakeClock,
) -> None:
    async def perform(task: IncomingTask, agent: Agent) -> str:
        await asyncio.Event().wait()

        return "Done"

    _, requester = await connect_requester({"on_task": perform})
    schedule_id = await schedule_daily(requester)

    await clock.advance(HOUR)
    canceled = await call_tool(requester, "cancel_task", {"taskId": f"{schedule_id}:1"})
    await flush()
    checked = await call_json(requester, "get_schedule", {"scheduleId": schedule_id})

    assert canceled.startswith("Canceled task")
    assert checked["status"] == "active"
    assert checked["running"] == []
    assert [run["status"] for run in checked["finished"]] == ["canceled"]


async def test_get_schedule_keeps_only_the_latest_20_unread_runs(
    clock: FakeClock,
) -> None:
    _, requester = await connect_requester()
    scheduled = await call_json(
        requester,
        "schedule_task",
        {"agent": "reporter", "task": "Ping", "cron": "* * * * *"},
    )
    schedule_id = scheduled["scheduleId"]

    for _ in range(25):
        await clock.advance(60)

    checked = await call_json(requester, "get_schedule", {"scheduleId": schedule_id})

    assert checked["runs"] == 25
    assert [run["taskId"] for run in checked["finished"]] == [
        f"{schedule_id}:{run}" for run in range(6, 26)
    ]


async def test_get_schedule_describes_the_event_that_started_each_trigger_run(
    clock: FakeClock,
) -> None:
    executor, requester = await connect_requester()
    scheduled = await call_json(
        requester,
        "schedule_task",
        {
            "agent": "reporter",
            "task": "Triage my email",
            "skill": "triage",
            "trigger": "new-email",
        },
    )

    await clock.advance(0)
    await executor.dispatch(
        DispatchedEvent(
            id="m1", summary="New email from Bob", event_keys=["mail:inbox"]
        )
    )
    await clock.advance(0)
    checked = await call_json(
        requester, "get_schedule", {"scheduleId": scheduled["scheduleId"]}
    )

    assert (scheduled["trigger"], scheduled["runs"]) == ("new-email", 0)
    assert "nextRunAt" not in scheduled
    assert [(run["status"], run["event"]) for run in checked["finished"]] == [
        ("completed", "New email from Bob")
    ]


async def test_list_schedules_counts_the_ended_runs_kept_for_get_schedule_as_unread(
    clock: FakeClock,
) -> None:
    listed_schedules: list[ListedSchedule] = []
    _, requester = await connect_requester(
        methods=construct_overseeing(listed_schedules)
    )
    schedule_id = await schedule_daily(requester)
    listed_schedules.append(construct_listed(schedule_id, runs=1))

    await clock.advance(HOUR)
    listed = await call_json(requester, "list_schedules", {})

    assert listed == {
        "schedules": [construct_listed(schedule_id, runs=1, unread=1).to_wire()]
    }


async def test_end_schedule_stops_a_schedule_from_running_again(
    clock: FakeClock,
) -> None:
    executed: list[str] = []

    def perform(task: IncomingTask, agent: Agent) -> str:
        executed.append(task.id)

        return report(task, agent)

    _, requester = await connect_requester({"on_task": perform})
    schedule_id = await schedule_daily(requester)

    await clock.advance(HOUR)
    ended = await call_tool(
        requester,
        "end_schedule",
        {"scheduleId": schedule_id, "reason": "No longer needed"},
    )
    await clock.advance(3 * DAY)
    checked = await call_json(requester, "get_schedule", {"scheduleId": schedule_id})

    assert (
        ended
        == f'Ended schedule "{schedule_id}". A run already in progress still finishes.'
    )
    assert executed == [f"{schedule_id}:1"]
    assert (checked["status"], checked["reason"], checked["runs"]) == (
        "ended",
        "No longer needed",
        1,
    )
    assert "nextRunAt" not in checked


async def test_end_schedule_ends_one_schedule_task_didnt_create_on_its_listed_agent(
    clock: FakeClock,
) -> None:
    executed: list[str] = []
    listed_schedules: list[ListedSchedule] = []

    def perform(task: IncomingTask, agent: Agent) -> str:
        executed.append(task.id)

        return report(task, agent)

    _, requester = await connect_requester(
        {"on_task": perform}, construct_overseeing(listed_schedules)
    )
    schedule = await requester.schedule(
        "reporter", "Digest", cron=Cron(expression="0 9 * * *")
    )
    listed_schedules.append(construct_listed(schedule.id))

    unknown = await call_tool(requester, "end_schedule", {"scheduleId": "s1"})
    await call_tool(requester, "end_schedule", {"scheduleId": schedule.id})
    await clock.advance(3 * DAY)

    assert unknown == 'Error: You scheduled no task "s1"'
    assert executed == []


async def test_get_schedule_refuses_one_schedule_task_didnt_create_without_a_relay_keeping_schedules() -> (
    None
):
    _, requester = await connect_requester()

    output = await call_tool(requester, "get_schedule", {"scheduleId": "s1"})

    assert output == "Error: This relay doesn't keep schedules"
