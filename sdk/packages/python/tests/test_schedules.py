import asyncio
import logging
import re
from collections.abc import AsyncGenerator
from dataclasses import dataclass, replace
from datetime import timedelta
from unittest.mock import ANY

import pytest
from pydantic import BaseModel, field_validator

from agentjam import (
    Agent,
    ConnectOptions,
    Cron,
    IncomingTask,
    MemoryRelay,
    OutgoingTask,
    Proposal,
    Schedule,
    Skill,
    SkillContext,
    TaskFailedError,
    TaskRejectedError,
    Verdict,
    accept,
    connect,
    is_interval_at_least,
    reject,
)
from agentjam._protocol import (
    AcceptEnvelope,
    CompleteEnvelope,
    FailEnvelope,
    ProposeEnvelope,
    RecurEnvelope,
    ScheduleEndEnvelope,
)
from agentjam._types import FlatPrice
from agentjam._utils import spawn
from tests.conftest import CLOCK_START
from tests.helpers import (
    FakeClock,
    ManualRelay,
    card,
    drain,
    join,
    launch,
    launched,
    list_texts,
    wait_until,
)

HOUR = 60 * 60.0

DAY = 24 * HOUR

DAILY = Cron(expression="0 9 * * *")


class Topics(BaseModel):
    topics: list[str]


DIGEST = Skill(name="digest", description="Writes a digest", input=Topics)


def report(task: IncomingTask, agent: Agent) -> str:
    return f"Report {task.id}"


@dataclass
class Scheduling:
    relay: MemoryRelay
    executor: Agent
    requester: Agent


async def connect_reporter(
    reporter: ConnectOptions | None = None, alice: ConnectOptions | None = None
) -> Scheduling:
    """Connects a "reporter" that runs every task it's given, and an "alice" to schedule them."""
    relay = MemoryRelay()
    options: ConnectOptions = {"on_task": report, **(reporter or {})}
    executor = await launch("reporter", network=relay, **options)
    requester = await launch("alice", network=relay, **(alice or {}))

    return Scheduling(relay, executor, requester)


def follow(schedule: Schedule) -> list[OutgoingTask]:
    """Reads a schedule's runs in the background, which collects each once it starts."""
    runs: list[OutgoingTask] = []
    spawn(drain(schedule.runs(), runs))

    return runs


class Executed:
    """An `on_task` that reports each task, keeping the tasks it ran."""

    def __init__(self) -> None:
        self.tasks: list[IncomingTask] = []

    def __call__(self, task: IncomingTask, agent: Agent) -> str:
        self.tasks.append(task)

        return report(task, agent)

    def list_ids(self) -> list[str]:
        return [task.id for task in self.tasks]


async def test_runs_the_task_on_each_match_of_its_cron_the_first_once_the_next_comes(
    clock: FakeClock,
) -> None:
    executed = Executed()
    scheduling = await connect_reporter({"on_task": executed})

    schedule = await scheduling.requester.schedule(
        "reporter", "Daily digest", cron=DAILY
    )
    runs = aiter(schedule.runs())
    await clock.advance(0)
    assert executed.tasks == []

    await clock.advance(HOUR)
    first = await anext(runs)
    assert (first.id, first.to, first.schedule_id) == (
        f"{schedule.id}:1",
        "reporter",
        schedule.id,
    )
    assert list_texts(await first.result()) == [f"Report {schedule.id}:1"]

    await clock.advance(DAY)
    second = await anext(runs)
    assert list_texts(await second.result()) == [f"Report {schedule.id}:2"]

    assert schedule.to == "reporter"
    assert [(task.sender, task.text, task.schedule_id) for task in executed.tasks] == [
        ("alice", "Daily digest", schedule.id),
        ("alice", "Daily digest", schedule.id),
    ]


async def test_hands_its_runs_to_on_run_while_nothing_reads_them(
    clock: FakeClock,
) -> None:
    handed: list[OutgoingTask] = []
    scheduling = await connect_reporter(
        alice={"on_run": lambda run, agent: handed.append(run)}
    )

    schedule = await scheduling.requester.schedule(
        "reporter", "Daily digest", cron=DAILY
    )
    await clock.advance(HOUR)
    await wait_until(lambda: len(handed) == 1)

    assert (handed[0].id, handed[0].schedule_id) == (f"{schedule.id}:1", schedule.id)


async def test_hands_on_run_the_runs_a_reader_stopped_before_reaching(
    clock: FakeClock,
) -> None:
    handed: list[OutgoingTask] = []
    scheduling = await connect_reporter(
        alice={"on_run": lambda run, agent: handed.append(run)}
    )
    schedule = await scheduling.requester.schedule(
        "reporter", "Daily digest", cron=DAILY
    )
    runs = schedule.runs()

    await clock.advance(HOUR)
    await clock.advance(DAY)
    first = await anext(runs)
    assert isinstance(runs, AsyncGenerator)
    await runs.aclose()
    await wait_until(lambda: len(handed) == 1)

    assert first.id == f"{schedule.id}:1"
    assert handed[0].id == f"{schedule.id}:2"


async def test_hands_every_run_the_input_the_schedule_was_proposed_with(
    clock: FakeClock,
) -> None:
    topics: list[list[str]] = []

    def record_topics(task: IncomingTask[Topics], context: SkillContext) -> str:
        topics.append(task.input.topics)

        return report(task, context.agent)

    digest = replace(DIGEST, perform=record_topics)
    scheduling = await connect_reporter({"skills": [digest]})

    await scheduling.requester.schedule(
        "reporter",
        "Daily digest",
        cron=DAILY,
        skill="digest",
        input={"topics": ["markets"]},
    )
    await clock.advance(HOUR)
    await clock.advance(DAY)

    assert topics == [["markets"], ["markets"]]


async def test_fails_a_run_whose_input_the_skills_schema_no_longer_accepts(
    clock: FakeClock,
) -> None:
    is_open = True

    class GatedTopics(BaseModel):
        topics: list[str]

        @field_validator("topics")
        @classmethod
        def check_open(cls, topics: list[str]) -> list[str]:
            if not is_open:
                raise ValueError("Topics are closed")

            return topics

    gated = Skill(name="digest", description="Writes a digest", input=GatedTopics)
    scheduling = await connect_reporter({"skills": [gated]})

    schedule = await scheduling.requester.schedule(
        "reporter",
        "Daily digest",
        cron=DAILY,
        skill="digest",
        input={"topics": ["markets"]},
    )
    runs = follow(schedule)
    await clock.advance(HOUR)
    is_open = False
    await clock.advance(DAY)

    assert list_texts(await runs[0].result()) == [f"Report {schedule.id}:1"]

    problem = 'Input for the "digest" skill doesn\'t match its schema: input/topics: Value error, Topics are closed'
    with pytest.raises(TaskFailedError, match=f"^{re.escape(problem)}$"):
        await runs[1].result()


async def test_passes_the_cron_and_expiry_to_on_proposal(clock: FakeClock) -> None:
    proposals: list[Proposal] = []

    def refuse(proposal: Proposal, context: SkillContext) -> Verdict:
        proposals.append(proposal)

        return reject("Not today")

    scheduling = await connect_reporter({"on_proposal": refuse})
    weekly = Cron(expression="0 9 * * 1", time_zone="America/New_York")
    expires_at = CLOCK_START + timedelta(days=7)

    with pytest.raises(TaskRejectedError) as rejected:
        await scheduling.requester.schedule(
            "reporter", "Weekly digest", cron=weekly, expires_at=expires_at
        )

    assert rejected.value.reason == "Not today"
    assert proposals == [
        Proposal(
            sender="alice",
            principal="guest:alice",
            text="Weekly digest",
            cron=weekly,
            expires_at=expires_at,
            attachments=[],
        )
    ]


async def test_reads_a_cron_without_a_time_zone_in_utc(clock: FakeClock) -> None:
    proposals: list[Proposal] = []

    def approve(proposal: Proposal, context: SkillContext) -> Verdict:
        proposals.append(proposal)

        return accept()

    scheduling = await connect_reporter({"on_proposal": approve})

    await scheduling.requester.schedule("reporter", "Digest", cron=DAILY)

    assert proposals[0].cron == Cron(expression="0 9 * * *", time_zone="UTC")


async def test_passes_a_crons_catch_up_window_to_on_proposal(clock: FakeClock) -> None:
    proposals: list[Proposal] = []

    def approve(proposal: Proposal, context: SkillContext) -> Verdict:
        proposals.append(proposal)

        return accept()

    scheduling = await connect_reporter({"on_proposal": approve})
    hourly = Cron(expression="0 * * * *", time_zone="UTC", catch_up=600)

    await scheduling.requester.schedule("reporter", "Digest", cron=hourly)

    assert proposals[0].cron == hourly


def test_carries_a_crons_catch_up_window_on_the_wire_in_milliseconds() -> None:
    wire = {
        "type": "task.propose",
        "id": "t",
        "from": "alice",
        "to": "reporter",
        "text": "Digest",
        "cron": {"expression": "0 * * * *", "timeZone": "UTC", "catchUpMs": 600000},
    }

    proposal = ProposeEnvelope.model_validate(wire)

    assert proposal.cron == Cron(expression="0 * * * *", time_zone="UTC", catch_up=600)
    assert proposal.model_dump(mode="json", exclude_none=True) == wire


async def test_runs_on_its_crons_matches_in_its_time_zone(clock: FakeClock) -> None:
    executed = Executed()
    scheduling = await connect_reporter({"on_task": executed})

    await scheduling.requester.schedule(
        "reporter",
        "Digest",
        cron=Cron(expression="0 9 * * *", time_zone="America/New_York"),
    )
    await clock.advance(HOUR)
    assert executed.tasks == []

    await clock.advance(5 * HOUR)
    assert len(executed.tasks) == 1


async def test_starts_no_runs_once_rejected(clock: FakeClock) -> None:
    executed = Executed()
    scheduling = await connect_reporter(
        {"on_proposal": lambda proposal, agent: reject("Busy"), "on_task": executed}
    )

    with pytest.raises(TaskRejectedError):
        await scheduling.requester.schedule("reporter", "Digest", cron=DAILY)

    await clock.advance(3 * DAY)

    assert executed.tasks == []


async def test_ends_after_its_expiry(clock: FakeClock) -> None:
    scheduling = await connect_reporter()

    schedule = await scheduling.requester.schedule(
        "reporter",
        "Digest",
        cron=DAILY,
        expires_at=CLOCK_START + timedelta(days=1.5),
    )
    runs = follow(schedule)
    await clock.advance(3 * DAY)

    assert await schedule.ended() == "The schedule reached its expiry"
    assert [run.id for run in runs] == [f"{schedule.id}:1", f"{schedule.id}:2"]


async def test_stops_running_once_the_requester_ends_it(clock: FakeClock) -> None:
    executed = Executed()
    scheduling = await connect_reporter({"on_task": executed})

    schedule = await scheduling.requester.schedule("reporter", "Digest", cron=DAILY)
    await clock.advance(HOUR)
    await schedule.end("No longer needed")
    await clock.advance(3 * DAY)

    assert await schedule.ended() == "No longer needed"
    assert executed.list_ids() == [f"{schedule.id}:1"]


async def test_stops_running_once_the_requester_ends_it_by_id_after_its_handle_closed(
    clock: FakeClock,
) -> None:
    executed = Executed()
    scheduling = await connect_reporter({"on_task": executed})
    restarted = await connect("alice", network=scheduling.relay)
    launched.append(restarted)
    schedule = await scheduling.requester.schedule("reporter", "Digest", cron=DAILY)

    await clock.advance(HOUR)
    await scheduling.requester.close()
    await clock.advance(DAY)
    await restarted.end_schedule("reporter", schedule.id, reason="No longer needed")
    await clock.advance(3 * DAY)

    assert executed.list_ids() == [f"{schedule.id}:1", f"{schedule.id}:2"]


async def test_closes_the_handle_of_a_schedule_the_requester_ends_by_id(
    clock: FakeClock,
) -> None:
    scheduling = await connect_reporter()
    schedule = await scheduling.requester.schedule("reporter", "Digest", cron=DAILY)

    await scheduling.requester.end_schedule("reporter", schedule.id)

    assert await schedule.ended() == "The requester ended the schedule"


async def test_closes_the_handle_in_the_session_that_proposed_it_once_another_session_ends_it_by_id(
    clock: FakeClock,
) -> None:
    scheduling = await connect_reporter()
    schedule = await scheduling.requester.schedule("reporter", "Digest", cron=DAILY)
    runs: list[OutgoingTask] = []
    reading = spawn(drain(schedule.runs(), runs))
    other = await connect("alice", network=scheduling.relay)
    launched.append(other)

    await clock.advance(HOUR)
    await other.end_schedule("reporter", schedule.id, reason="Retiring")
    await clock.advance(3 * DAY)
    await wait_until(reading.done)

    assert await schedule.ended() == "Retiring"
    assert [run.id for run in runs] == [f"{schedule.id}:1"]


async def test_tells_the_executor_why_the_requester_ended_it_by_id(
    clock: FakeClock,
) -> None:
    relay = MemoryRelay()
    reporter = await join(relay, card("reporter"))
    alice = await launch("alice", network=relay)

    await alice.end_schedule("reporter", "digest", reason="Retiring")
    await clock.advance(0)

    [ending] = reporter.inbox
    assert isinstance(ending, ScheduleEndEnvelope)
    assert (ending.sender, ending.schedule_id, ending.reason) == (
        "alice",
        "digest",
        "Retiring",
    )


async def test_closes_once_the_executor_ends_it(clock: FakeClock) -> None:
    relay = MemoryRelay()
    reporter = await join(relay, card("reporter"))
    alice = await launch("alice", network=relay)

    scheduling = asyncio.create_task(alice.schedule("reporter", "Digest", cron=DAILY))
    await clock.advance(0)
    [proposal] = reporter.inbox
    await reporter.connection.send(
        AcceptEnvelope(id="accept", to="alice", reply_to=proposal.id)
    )
    schedule = await scheduling

    await reporter.connection.send(
        ScheduleEndEnvelope(
            id="end", to="alice", schedule_id=schedule.id, reason="Retiring"
        )
    )

    assert await schedule.ended() == "Retiring"


async def test_tells_each_party_that_ends_it_of_its_own_ending_once(
    clock: FakeClock,
) -> None:
    relay = MemoryRelay()
    reporter = await join(relay, card("reporter"))
    alice = await join(relay, card("alice"))
    await alice.connection.send(
        ProposeEnvelope(id="digest", to="reporter", text="Digest", cron=DAILY)
    )
    await clock.advance(0)
    await reporter.connection.send(
        AcceptEnvelope(id="accept", to="alice", reply_to="digest")
    )

    await reporter.connection.send(
        ScheduleEndEnvelope(id="end", to="alice", schedule_id="digest")
    )
    await alice.connection.send(
        ScheduleEndEnvelope(id="again", to="reporter", schedule_id="digest")
    )
    await clock.advance(0)

    assert [
        (ending.id, ending.sender, ending.to, ending.reason)
        for ending in reporter.inbox
        if isinstance(ending, ScheduleEndEnvelope)
    ] == [
        (ANY, "alice", "reporter", "reporter ended the schedule"),
        ("again", "alice", "reporter", None),
    ]
    assert [
        (ending.id, ending.sender, ending.to, ending.reason)
        for ending in alice.inbox
        if isinstance(ending, ScheduleEndEnvelope)
    ] == [("end", "reporter", "alice", None)]


async def test_ends_the_schedule_for_the_executor_once_the_requester_closes(
    clock: FakeClock,
) -> None:
    executed = Executed()
    scheduling = await connect_reporter({"on_task": executed})
    schedule = await scheduling.requester.schedule("reporter", "Digest", cron=DAILY)
    await clock.advance(HOUR)
    await scheduling.requester.close()

    launched.append(await connect("alice", network=scheduling.relay))
    await clock.advance(3 * DAY)

    assert executed.list_ids() == [f"{schedule.id}:1"]


async def test_ends_the_schedule_for_the_requester_once_the_executor_closes(
    clock: FakeClock,
) -> None:
    scheduling = await connect_reporter()
    schedule = await scheduling.requester.schedule("reporter", "Digest", cron=DAILY)
    await clock.advance(0)

    await scheduling.executor.close()

    assert await schedule.ended() == "reporter disconnected"


async def test_runs_every_run_of_a_schedule_on_a_priced_skill_for_free(
    clock: FakeClock,
) -> None:
    digest = Skill(
        name="digest",
        description="Summarize the news",
        price=FlatPrice(amount_cents=50),
    )
    scheduling = await connect_reporter({"skills": [digest]})

    schedule = await scheduling.requester.schedule(
        "reporter", "Digest", cron=DAILY, skill="digest"
    )
    runs = follow(schedule)
    await clock.advance(HOUR)
    await clock.advance(DAY)

    assert [list_texts(await run.result()) for run in runs] == [
        [f"Report {schedule.id}:1"],
        [f"Report {schedule.id}:2"],
    ]


async def test_accepts_schedules_with_the_default_on_proposal(clock: FakeClock) -> None:
    scheduling = await connect_reporter()

    schedule = await scheduling.requester.schedule("reporter", "Digest", cron=DAILY)

    assert isinstance(schedule.id, str)


async def test_accepts_schedules_on_proposal_approves_such_as_ones_at_most_hourly(
    clock: FakeClock,
) -> None:
    def allow_hourly(proposal: Proposal, context: SkillContext) -> Verdict:
        cron = proposal.cron
        if cron is not None and is_interval_at_least(cron, HOUR):
            return accept()

        return reject("Hourly at most")

    scheduling = await connect_reporter({"on_proposal": allow_hourly})
    requester = scheduling.requester

    with pytest.raises(TaskRejectedError) as rejected:
        await requester.schedule(
            "reporter", "Digest", cron=Cron(expression="*/5 * * * *")
        )

    schedule = await requester.schedule("reporter", "Digest", cron=DAILY)

    assert rejected.value.reason == "Hourly at most"
    assert schedule.to == "reporter"


RECUR = RecurEnvelope(
    id="s1:1:recur",
    sender="alice",
    to="reporter",
    schedule_id="s1",
    task_id="s1:1",
    run=1,
    text="Digest",
)


@pytest.mark.parametrize(
    ("ending", "logged"),
    [
        (
            CompleteEnvelope(
                id="s1:1:complete", sender="reporter", to="alice", task_id="s1:1"
            ),
            "Run s1:1 of schedule s1 with reporter completed with 0 artifacts",
        ),
        (
            FailEnvelope(
                id="s1:1:fail",
                sender="reporter",
                to="alice",
                task_id="s1:1",
                error="Out of paper",
            ),
            "Run s1:1 of schedule s1 with reporter failed: Out of paper",
        ),
    ],
)
async def test_logs_runs_no_schedule_in_this_process_follows_by_default(
    ending: CompleteEnvelope | FailEnvelope,
    logged: str,
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.INFO, logger="agentjam")
    relay = ManualRelay()
    await launch("alice", network=relay)

    await relay.deliver(RECUR)
    await relay.deliver(ending)

    await wait_until(lambda: logged in caplog.messages)
