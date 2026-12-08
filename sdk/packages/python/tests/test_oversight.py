from datetime import UTC, datetime
from unittest.mock import AsyncMock, call

import pytest

from agentjam import (
    Agent,
    AgentJamError,
    FollowUpCondition,
    HistoryPage,
    HistoryQuery,
    ListedSchedule,
    MemoryRelay,
    PastTask,
    ScheduleAmendment,
    ScheduleFollowUp,
    ScheduleReport,
    ScheduleView,
    TaskView,
    TriggerCadence,
)
from agentjam._protocol import CancelEnvelope
from tests.helpers import ExtendedRelay, card, flush, join, launch

TASK = TaskView(
    task_id="t1",
    executor="scanner",
    text="Scan the repo",
    status="working",
    log=[],
    last_sequence=0,
    created_at="2026-01-05T08:00:00.000Z",
    updated_at="2026-01-05T08:00:00.000Z",
)

SCHEDULE = ScheduleView(
    schedule_id="s1",
    executor="scanner",
    text="Scan the repo",
    cadence=TriggerCadence(trigger="push", config={"branch": "main"}),
    status="active",
    runs=2,
    upcoming=[],
    created_at="2026-01-05T08:00:00.000Z",
)

REPORT = ScheduleReport(**SCHEDULE.model_dump(), finished=[TASK])

LISTED = ListedSchedule(**SCHEDULE.model_dump(), unread=1)

RUNS = HistoryPage(
    tasks=[
        PastTask(
            requester="alice",
            id="s1:2",
            run=2,
            status="completed",
            has_result=True,
            created_at=datetime(2026, 1, 5, 9, tzinfo=UTC),
        )
    ],
    next="cursor-2",
)

THEN = ScheduleFollowUp(
    when=FollowUpCondition(condition="it found a security issue"),
    to="notifier",
    skill="notify",
)

AMENDMENT = ScheduleAmendment(schedule=SCHEDULE, preparation_id="p1")


def construct_overseeing() -> dict[str, AsyncMock]:
    return {
        "inspect_task": AsyncMock(return_value=TASK),
        "inspect_schedule": AsyncMock(return_value=REPORT),
        "list_schedules": AsyncMock(return_value=[LISTED]),
        "list_runs": AsyncMock(return_value=RUNS),
        "update_follow_up": AsyncMock(return_value=AMENDMENT),
    }


async def launch_overseer(methods: dict[str, AsyncMock]) -> Agent:
    return await launch("alice", network=ExtendedRelay(MemoryRelay(), **methods))


async def test_report_a_delegated_task_as_the_relay_keeps_it() -> None:
    methods = construct_overseeing()
    alice = await launch_overseer(methods)

    assert await alice.inspect_task("t1") == TASK

    methods["inspect_task"].assert_awaited_once_with("t1")


async def test_report_a_schedule_with_its_newly_finished_runs() -> None:
    methods = construct_overseeing()
    alice = await launch_overseer(methods)

    assert await alice.inspect_schedule("s1") == REPORT

    methods["inspect_schedule"].assert_awaited_once_with("s1")


async def test_list_the_schedules_this_agent_requested() -> None:
    alice = await launch_overseer(construct_overseeing())

    assert await alice.list_schedules() == [LISTED]


async def test_list_a_schedules_runs_from_the_newest_page_by_default() -> None:
    methods = construct_overseeing()
    alice = await launch_overseer(methods)

    assert await alice.list_runs("s1") == RUNS
    await alice.list_runs("s1", cursor="cursor-2", limit=5)

    assert methods["list_runs"].await_args_list == [
        call("s1", HistoryQuery()),
        call("s1", HistoryQuery(cursor="cursor-2", limit=5)),
    ]


async def test_replace_or_remove_a_schedules_follow_up() -> None:
    methods = construct_overseeing()
    alice = await launch_overseer(methods)

    assert await alice.update_follow_up("s1", THEN) == AMENDMENT
    await alice.update_follow_up("s1", None)

    assert methods["update_follow_up"].await_args_list == [
        call("s1", THEN),
        call("s1", None),
    ]


async def test_cancel_a_task_without_its_handle_through_the_executor_the_relay_names() -> (
    None
):
    relay = MemoryRelay()
    scanner = await join(relay, card("scanner"))
    alice = await launch(
        "alice", network=ExtendedRelay(relay, **construct_overseeing())
    )

    await alice.cancel_task("t1", reason="Not needed anymore")
    await flush()

    [cancel] = scanner.inbox
    assert isinstance(cancel, CancelEnvelope)
    assert (cancel.sender, cancel.task_id, cancel.reason) == (
        "alice",
        "t1",
        "Not needed anymore",
    )


async def test_leave_a_task_without_its_handle_alone_once_it_ended() -> None:
    relay = MemoryRelay()
    scanner = await join(relay, card("scanner"))
    methods = construct_overseeing()
    methods["inspect_task"] = AsyncMock(
        return_value=TASK.model_copy(update={"status": "completed"})
    )
    alice = await launch("alice", network=ExtendedRelay(relay, **methods))

    await alice.cancel_task("t1")
    await flush()

    assert scanner.inbox == []


async def test_refuse_when_the_relay_keeps_no_tasks_or_schedules() -> None:
    alice = await launch("alice", network=MemoryRelay())

    with pytest.raises(AgentJamError, match="doesn't keep tasks"):
        await alice.inspect_task("t1")
    with pytest.raises(AgentJamError, match="doesn't keep tasks"):
        await alice.cancel_task("t1")
    with pytest.raises(AgentJamError, match="doesn't keep schedules"):
        await alice.inspect_schedule("s1")
    with pytest.raises(AgentJamError, match="doesn't keep schedules"):
        await alice.list_schedules()
    with pytest.raises(AgentJamError, match="doesn't keep schedules"):
        await alice.list_runs("s1")
    with pytest.raises(AgentJamError, match="doesn't keep schedules"):
        await alice.update_follow_up("s1", None)
