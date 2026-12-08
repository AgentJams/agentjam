from dataclasses import replace
from typing import Unpack

import pytest

from agentjam import (
    Agent,
    AgentJamError,
    ConnectOptions,
    Cron,
    MemoryRelay,
    Proposal,
    Skill,
    SkillContext,
    TaskRejectedError,
    Trigger,
    TriggerChoice,
    Verdict,
    accept,
    create,
    reject,
)
from agentjam._protocol import DeliveredEnvelope
from tests.helpers import launch

DAILY = Cron(expression="0 9 * * *")

NEW_FILING = TriggerChoice(name="new-filing", config={})

FILINGS = Trigger(
    description="Fires for each new filing",
    config={"type": "object"},
    on_schedule_active=lambda schedule, context: None,
)

NOTARIZE = Skill(
    name="notarize", description="Notarizes a document", runs_as=["oneOff", "cron"]
)

WATCH = Skill(
    name="watch",
    description="Watches filings",
    runs_as=["trigger"],
    triggers={"new-filing": FILINGS},
)

BOOK_FLIGHT = Skill(
    name="Book Flight", description="Books a flight", runs_as=["oneOff"]
)


async def serve_notary(**options: Unpack[ConnectOptions]) -> tuple[Agent, Agent]:
    """Connects a "notary" with the run-mode skills on a fresh relay, along with an "alice" to propose to it."""
    network = MemoryRelay()
    settings: ConnectOptions = {
        "skills": [NOTARIZE, WATCH, BOOK_FLIGHT],
        "on_task": lambda task, agent: "Done",
        **options,
    }
    notary = await launch("notary", network=network, **settings)
    alice = await launch("alice", network=network)

    return notary, alice


async def test_publishes_the_modes_a_skill_runs_as_on_its_card() -> None:
    notary, _ = await serve_notary()

    assert [card.runs_as for card in notary.card.skills] == [
        ["oneOff", "cron"],
        ["trigger"],
        ["oneOff"],
    ]
    assert notary.card.skills[0].to_wire()["runsAs"] == ["oneOff", "cron"]


async def test_refuses_a_trigger_schedule_of_a_skill_that_runs_once_or_on_a_cron() -> (
    None
):
    _, alice = await serve_notary()

    with pytest.raises(
        TaskRejectedError,
        match='The "notarize" skill runs only as a one-off task or a cron schedule, so it can\'t be scheduled on a trigger',
    ):
        await alice.schedule("notary", "Notarize", skill="notarize", trigger=NEW_FILING)


async def test_refuses_a_one_off_task_of_a_skill_that_runs_only_on_a_trigger() -> None:
    _, alice = await serve_notary()

    with pytest.raises(
        TaskRejectedError,
        match='The "watch" skill runs only as a triggered schedule, so it can\'t run as a one-off task',
    ):
        await alice.propose("notary", "Watch", skill="watch")


async def test_refuses_a_cron_schedule_of_a_skill_that_runs_only_once() -> None:
    _, alice = await serve_notary()

    with pytest.raises(
        TaskRejectedError,
        match='The "Book Flight" skill runs only as a one-off task, so it can\'t be scheduled on a cron',
    ):
        await alice.schedule("notary", "Book daily", skill="Book Flight", cron=DAILY)


async def test_runs_the_work_a_skills_modes_allow() -> None:
    _, alice = await serve_notary()

    task = await alice.propose("notary", "Book", skill="Book Flight")
    schedule = await alice.schedule(
        "notary", "Watch", skill="watch", trigger=NEW_FILING
    )

    assert len(await task.result()) == 1
    assert schedule.id


async def test_check_proposal_refuses_a_disallowed_mode_before_on_proposal() -> None:
    gated: list[Proposal] = []

    def gate(proposal: Proposal, context: SkillContext) -> Verdict:
        gated.append(proposal)

        return accept()

    notary, _ = await serve_notary(on_proposal=gate)
    proposal = Proposal(
        sender="alice", principal="guest:alice", text="Notarize", skill="notarize"
    )

    assert notary.check_proposal(replace(proposal, trigger=NEW_FILING)) == reject(
        'The "notarize" skill runs only as a one-off task or a cron schedule, so it can\'t be scheduled on a trigger'
    )
    assert notary.check_proposal(replace(proposal, cron=DAILY)) == accept()
    assert gated == []


async def test_a_memory_relay_enforces_them_before_the_executor_sees_the_proposal() -> (
    None
):
    network = MemoryRelay()
    await create("notary", network=network, skills=[NOTARIZE])
    received: list[DeliveredEnvelope] = []

    async def receive(envelope: DeliveredEnvelope) -> None:
        received.append(envelope)

    await network.connect("notary", receive)
    alice = await launch("alice", network=network)

    with pytest.raises(
        TaskRejectedError, match="so it can't be scheduled on a trigger"
    ):
        await alice.schedule("notary", "Notarize", skill="notarize", trigger=NEW_FILING)

    assert received == []


@pytest.mark.parametrize(
    ("skill", "problem"),
    [
        (replace(NOTARIZE, runs_as=[]), "must list each of its run modes once"),
        (
            replace(NOTARIZE, runs_as=["cron", "cron"]),
            "must list each of its run modes once",
        ),
        (
            replace(WATCH, triggers={}),
            "runs on a trigger, so it must declare at least one",
        ),
    ],
)
async def test_skills_must_list_modes_once_and_a_trigger_to_run_on(
    skill: Skill, problem: str
) -> None:
    with pytest.raises(AgentJamError, match=problem):
        await create("notary", network=MemoryRelay(), skills=[skill])
