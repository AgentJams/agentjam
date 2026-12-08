from dataclasses import dataclass

from agentjam import (
    Agent,
    IncomingTask,
    MemoryRelay,
    Proposal,
    Skill,
    SkillContext,
    Trigger,
    TriggerChoice,
    TriggerContext,
    TriggerSchedule,
    Verdict,
    accept,
)
from agentjam._protocol import ProposeEnvelope
from tests.helpers import ManualRelay, launch, wait_until

MAIL_CONFIG = {
    "type": "object",
    "properties": {"from": {"type": "string"}},
    "required": ["from"],
}


@dataclass
class Principals:
    proposals: list[str]
    tasks: list[str]
    schedules: list[str]


async def record_principals(network: MemoryRelay) -> Principals:
    """Connects an "inbox" that records what it's proposed, runs and starts, then has alice propose and schedule it."""
    proposals: list[Proposal] = []
    tasks: list[IncomingTask] = []
    schedules: list[TriggerSchedule] = []

    def activate(schedule: TriggerSchedule, context: TriggerContext) -> None:
        schedules.append(schedule)

    def approve(proposal: Proposal, context: SkillContext) -> Verdict:
        proposals.append(proposal)

        return accept()

    def triage(task: IncomingTask, agent: Agent) -> str:
        tasks.append(task)

        return "Triaged"

    trigger = Trigger(
        description="Fires for each new email from a sender",
        config=MAIL_CONFIG,
        on_schedule_active=activate,
    )
    skill = Skill(
        name="triage", description="Triages email", triggers={"new-email": trigger}
    )
    await launch(
        "inbox", network=network, skills=[skill], on_proposal=approve, on_task=triage
    )
    alice = await launch("alice", network=network)

    await (await alice.propose("inbox", "Triage", skill="triage")).result()
    schedule = await alice.schedule(
        "inbox",
        "Triage my email",
        skill="triage",
        trigger=TriggerChoice(name="new-email", config={"from": "boss@acme.com"}),
    )
    await wait_until(lambda: len(schedules) == 1)
    await schedule.end()

    return Principals(
        proposals=[proposal.principal for proposal in proposals],
        tasks=[task.principal for task in tasks],
        schedules=[schedule.principal for schedule in schedules],
    )


async def test_is_the_proposer_as_a_guest_on_a_memory_relay_that_names_no_human_behind_it() -> (
    None
):
    principals = await record_principals(MemoryRelay())

    assert principals == Principals(
        proposals=["guest:alice", "guest:alice"],
        tasks=["guest:alice"],
        schedules=["guest:alice"],
    )


async def test_is_the_email_of_the_human_a_memory_relay_names_behind_the_proposer() -> (
    None
):
    network = MemoryRelay(humans={"alice": "ada@example.com"})

    principals = await record_principals(network)

    assert principals == Principals(
        proposals=["ada@example.com", "ada@example.com"],
        tasks=["ada@example.com"],
        schedules=["ada@example.com"],
    )


async def test_is_the_email_of_the_human_behind_the_chains_first_proposer_on_the_tasks_delegated_down_it() -> (
    None
):
    network = MemoryRelay(humans={"alice": "ada@example.com"})
    principals: list[str] = []

    def translate(task: IncomingTask, agent: Agent) -> str:
        principals.append(task.principal)

        return "Bonjour"

    async def plan(task: IncomingTask, agent: Agent) -> str:
        principals.append(task.principal)
        await (await agent.propose("translator", task.text)).result()

        return "Translated"

    await launch("translator", network=network, on_task=translate)
    await launch("planner", network=network, on_task=plan)
    alice = await launch("alice", network=network)

    await (await alice.propose("planner", "Hello")).result()

    assert principals == ["ada@example.com", "ada@example.com"]


async def test_falls_back_to_the_proposer_as_a_guest_when_the_relay_sends_none() -> (
    None
):
    relay = ManualRelay()
    proposals: list[Proposal] = []
    tasks: list[IncomingTask] = []

    def approve(proposal: Proposal, context: SkillContext) -> Verdict:
        proposals.append(proposal)

        return accept()

    def run(task: IncomingTask, agent: Agent) -> str:
        tasks.append(task)

        return "Done"

    await launch("bob", network=relay, on_proposal=approve, on_task=run)

    await relay.deliver(
        ProposeEnvelope(id="t1", sender="alice", to="bob", text="Do it")
    )
    await wait_until(lambda: len(tasks) == 1)

    assert proposals[0].principal == "guest:alice"
    assert tasks[0].principal == "guest:alice"
