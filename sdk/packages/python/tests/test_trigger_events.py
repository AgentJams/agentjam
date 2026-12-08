from typing import Literal

import pytest
from pydantic import BaseModel, field_validator

from agentjam import (
    FiredEvent,
    IncomingTask,
    JsonObject,
    MemoryRelay,
    OutgoingTask,
    Skill,
    SkillContext,
    TaskFailedError,
    Trigger,
    TriggerChoice,
    TriggerContext,
    TriggerEvent,
    TriggerSchedule,
)
from agentjam._protocol import FailEnvelope, RecurEnvelope, RecurEvent
from agentjam._utils import spawn
from tests.helpers import ManualRelay, drain, launch, list_texts, wait_until


class SentryError(BaseModel):
    issue: str
    level: Literal["error", "fatal"]

    @field_validator("issue")
    @classmethod
    def strip_issue(cls, issue: str) -> str:
        if not issue.strip():
            raise ValueError("Issues aren't blank")

        return issue.strip()


def ignore_schedule(schedule: TriggerSchedule, context: TriggerContext) -> None:
    return None


ERROR_REPORTED = Trigger(
    description="Sentry reports an error",
    config={"type": "object"},
    event=SentryError,
    on_schedule_active=ignore_schedule,
)

DEPLOYED = Trigger(
    description="A deploy finishes",
    config={"type": "object"},
    on_schedule_active=ignore_schedule,
)


async def fire_error(event: TriggerEvent) -> tuple[OutgoingTask, list[FiredEvent]]:
    """Connects a "watcher" whose skill runs on a typed "error_reported" trigger, and an "alice" whose schedule of it
    fires `event`."""
    events: list[FiredEvent] = []

    async def fire(schedule: TriggerSchedule, context: TriggerContext) -> None:
        await context.fire(event)

    def perform(task: IncomingTask, ctx: SkillContext) -> str:
        assert task.event is not None
        events.append(task.event)

        return f"Triaged {task.event.data.issue}"

    triage = Skill(
        name="triage",
        description="Triages errors",
        runs_as=["trigger"],
        triggers={
            "error_reported": Trigger(
                description=ERROR_REPORTED.description,
                config=ERROR_REPORTED.config,
                event=SentryError,
                on_schedule_active=fire,
            )
        },
        perform=perform,
    )
    network = MemoryRelay()
    await launch("watcher", network=network, skills=[triage])
    alice = await launch("alice", network=network)

    schedule = await alice.schedule(
        "watcher",
        "Triage errors",
        skill="triage",
        trigger=TriggerChoice(name="error_reported", config={}),
    )
    runs: list[OutgoingTask] = []
    spawn(drain(schedule.runs(), runs))
    await wait_until(lambda: len(runs) == 1)

    return runs[0], events


SENTRY_DATA: JsonObject = {"issue": " 42 ", "level": "error"}


async def deliver_run(
    triggers: dict[str, Trigger],
    *,
    trigger: str | None = None,
    event_data: JsonObject | None = SENTRY_DATA,
) -> tuple[list[FiredEvent | None], ManualRelay]:
    """Connects a "watcher" with `triggers` on a manual relay, and delivers it a run of an event naming `trigger`, if
    any."""
    relay = ManualRelay()
    events: list[FiredEvent | None] = []

    def perform(task: IncomingTask, ctx: SkillContext) -> None:
        events.append(task.event)

    triage = Skill(
        name="triage", description="Triages errors", triggers=triggers, perform=perform
    )
    await launch("watcher", network=relay, skills=[triage])

    await relay.deliver(
        RecurEnvelope(
            id="s1:1:notice",
            sender="alice",
            to="watcher",
            schedule_id="s1",
            task_id="s1:1",
            run=1,
            text="Triage errors",
            skill="triage",
            event_id="e1",
            summary="TypeError",
            event_data=event_data,
            event=None if trigger is None else RecurEvent(trigger=trigger),
        )
    )
    await wait_until(
        lambda: any(
            draft.type in ("task.complete", "task.fail") for draft in relay.sent
        )
    )

    return events, relay


async def test_hands_perform_the_event_data_its_triggers_schema_parsed() -> None:
    run, events = await fire_error(
        TriggerEvent(
            id="e1",
            summary="TypeError in checkout",
            data={"issue": " 42 ", "level": "error"},
        )
    )

    assert list_texts(await run.result()) == ["Triaged 42"]
    assert events == [
        FiredEvent(
            id="e1",
            summary="TypeError in checkout",
            name="error_reported",
            data=SentryError(issue="42", level="error"),
        )
    ]


async def test_fails_a_run_whose_event_data_the_schema_refuses() -> None:
    run, events = await fire_error(
        TriggerEvent(
            id="e1", summary="Blank error", data={"issue": "   ", "level": "error"}
        )
    )

    with pytest.raises(
        TaskFailedError,
        match='Event data of the "error_reported" trigger doesn\'t match its schema: data/issue:',
    ):
        await run.result()

    assert events == []


async def test_parses_by_the_skills_only_trigger_when_the_relay_names_none() -> None:
    events, _ = await deliver_run({"error_reported": ERROR_REPORTED})

    assert events == [
        FiredEvent(
            id="e1",
            summary="TypeError",
            name="error_reported",
            data=SentryError(issue="42", level="error"),
        )
    ]


async def test_parses_by_the_schema_of_the_trigger_the_relay_names_among_several() -> (
    None
):
    events, _ = await deliver_run(
        {"deployed": DEPLOYED, "error_reported": ERROR_REPORTED},
        trigger="error_reported",
    )

    assert events == [
        FiredEvent(
            id="e1",
            summary="TypeError",
            name="error_reported",
            data=SentryError(issue="42", level="error"),
        )
    ]


async def test_fails_a_run_before_perform_when_the_relay_names_none_of_several() -> (
    None
):
    events, relay = await deliver_run(
        {"error_reported": ERROR_REPORTED, "deployed": DEPLOYED}
    )

    assert events == []
    assert [
        (draft.task_id, draft.error)
        for draft in relay.sent
        if isinstance(draft, FailEnvelope)
    ] == [
        (
            "s1:1",
            'Event "e1" didn\'t name which of the "triage" skill\'s triggers fired it',
        )
    ]


async def test_fails_a_run_before_perform_when_the_relay_names_a_trigger_the_skill_doesnt_declare() -> (
    None
):
    events, relay = await deliver_run(
        {"error_reported": ERROR_REPORTED}, trigger="deployed"
    )

    assert events == []
    assert [
        (draft.task_id, draft.error)
        for draft in relay.sent
        if isinstance(draft, FailEnvelope)
    ] == [
        (
            "s1:1",
            'Event "e1" named the "deployed" trigger, which the "triage" skill doesn\'t declare',
        )
    ]


async def test_hands_perform_the_event_the_relay_names_for_a_skill_that_declares_no_triggers() -> (
    None
):
    events, _ = await deliver_run({}, trigger="deployed")

    assert events == [
        FiredEvent(id="e1", summary="TypeError", name="deployed", data=SENTRY_DATA)
    ]


async def test_hands_perform_an_empty_object_as_the_data_of_an_event_fired_without_any() -> (
    None
):
    events, _ = await deliver_run({"deployed": DEPLOYED}, event_data=None)

    assert events == [
        FiredEvent(id="e1", summary="TypeError", name="deployed", data={})
    ]
