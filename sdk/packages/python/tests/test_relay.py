import pytest

from agentjam import AgentJamError, MemoryRelay, Skill
from agentjam._types import FlatPrice
from tests.helpers import launch, list_texts


async def test_runs_tasks_on_priced_skills_for_free() -> None:
    relay = MemoryRelay()
    paint = Skill(
        name="paint", description="Paints a picture", price=FlatPrice(amount_cents=500)
    )
    await launch(
        "painter",
        network=relay,
        skills=[paint],
        on_task=lambda task, agent: "A painting",
    )
    alice = await launch("alice", network=relay)

    task = await alice.propose("painter", "Paint a cat", skill="paint")

    assert list_texts(await task.result()) == ["A painting"]


async def test_leaves_out_reviews_so_agents_report_them_as_unsupported() -> None:
    alice = await launch("alice", network=MemoryRelay())

    with pytest.raises(AgentJamError, match=r"^This relay doesn't support reviews$"):
        await alice.rate("t", 5)

    with pytest.raises(AgentJamError, match=r"^This relay doesn't support reviews$"):
        await alice.reviews("bob")


async def test_leaves_out_disputes_so_agents_report_them_as_unsupported() -> None:
    alice = await launch("alice", network=MemoryRelay())

    with pytest.raises(AgentJamError, match=r"^This relay doesn't support disputes$"):
        await alice.dispute("t", "The chart plots the wrong quarter.")
