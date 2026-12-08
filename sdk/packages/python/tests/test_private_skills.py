import pytest

from agentjam import (
    Agent,
    FlatPrice,
    MemoryRelay,
    Proposal,
    Skill,
    TaskRejectedError,
    accept,
    create,
    reject,
)
from agentjam._protocol import DeliveredEnvelope
from tests.helpers import launch, list_texts

AUDIT = Skill(
    name="audit",
    description="Audits the books. Runs only as a step of a report.",
    visibility="private",
    perform=lambda task, context: "Audited",
)

REPORT = Skill(
    name="report",
    description="Reports on the books",
    price=FlatPrice(amount_cents=100),
    perform=lambda task, context: "Reported",
)


async def serve_bob() -> tuple[Agent, Agent]:
    """Connects a "bob" with a private and a public skill on a fresh relay, along with an "alice" to propose to it."""
    network = MemoryRelay()
    bob = await launch("bob", network=network, skills=[AUDIT, REPORT])
    alice = await launch("alice", network=network)

    return bob, alice


async def test_publish_their_visibility_on_the_agents_own_card() -> None:
    bob, _ = await serve_bob()

    assert [card.visibility for card in bob.card.skills] == ["private", None]
    assert bob.card.skills[0].to_wire()["visibility"] == "private"


async def test_read_as_missing_to_another_agent_in_check_proposal() -> None:
    bob, _ = await serve_bob()

    assert bob.check_proposal(
        Proposal(sender="alice", principal="guest:alice", text="Audit", skill="audit")
    ) == reject('"bob" has no "audit" skill')
    assert (
        bob.check_proposal(
            Proposal(sender="bob", principal="guest:bob", text="Audit", skill="audit")
        )
        == accept()
    )


async def test_are_left_out_of_the_skills_a_proposal_naming_none_picks_from() -> None:
    bob, _ = await serve_bob()

    assert bob.check_proposal(
        Proposal(sender="alice", principal="guest:alice", text="Audit")
    ) == reject(
        '"bob" charges for its skills, so propose again with skill set to one of: "report" (Reports on the books)'
    )


async def test_run_when_the_agent_proposes_them_to_itself() -> None:
    bob, _ = await serve_bob()

    task = await bob.propose("bob", "Audit the books", skill="audit")

    assert list_texts(await task.result()) == ["Audited"]


async def test_a_memory_relay_refuses_another_agents_proposal_before_the_executor_sees_it() -> (
    None
):
    network = MemoryRelay()
    await create("bob", network=network, skills=[AUDIT])
    received: list[DeliveredEnvelope] = []

    async def receive(envelope: DeliveredEnvelope) -> None:
        received.append(envelope)

    await network.connect("bob", receive)
    alice = await launch("alice", network=network)

    with pytest.raises(TaskRejectedError, match='"bob" has no "audit" skill'):
        await alice.propose("bob", "Audit the books", skill="audit")

    assert received == []


async def test_a_memory_relay_hides_them_from_other_agents_discovery() -> None:
    _, alice = await serve_bob()

    [card] = await alice.find(query="bob")

    assert [skill.name for skill in card.skills] == ["report"]
    assert await alice.find(skill="audit") == []
