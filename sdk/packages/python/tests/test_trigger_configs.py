import pytest
from pydantic import BaseModel, field_validator

from agentjam import (
    Agent,
    MemoryRelay,
    Proposal,
    Skill,
    SkillContext,
    TaskRejectedError,
    Trigger,
    TriggerChoice,
    TriggerContext,
    TriggerSchedule,
    Verdict,
    accept,
    reject,
)
from tests.helpers import launch, wait_until


class CiFailedConfig(BaseModel):
    branch: str

    @field_validator("branch")
    @classmethod
    def strip_branch(cls, branch: str) -> str:
        if " " in branch.strip():
            raise ValueError("Branches have no spaces")

        return branch.strip()


def check_branch(branch: str) -> Verdict:
    return accept() if branch == "main" else reject(f"Only main, not {branch}")


class Fixer:
    """A "fixer" whose skill runs on a typed "ci_failed" trigger, recording what its hooks see."""

    def __init__(self) -> None:
        self.watched: list[TriggerSchedule] = []
        self.proposals: list[Proposal] = []
        self.skill = Skill(
            name="fix-ci",
            description="Fixes failing CI",
            runs_as=["trigger"],
            triggers={
                "ci_failed": Trigger(
                    description="CI fails on a branch",
                    config=CiFailedConfig,
                    on_schedule_active=self.watch,
                )
            },
            consider=self.consider,
            perform=lambda task, ctx: "Fixed",
        )

    def watch(self, schedule: TriggerSchedule, context: TriggerContext) -> None:
        self.watched.append(schedule)

    def consider(self, proposal: Proposal, ctx: SkillContext) -> Verdict:
        self.proposals.append(proposal)
        trigger = proposal.trigger

        return accept() if trigger is None else check_branch(trigger.config.branch)


async def serve_fixer() -> tuple[Fixer, Agent, Agent]:
    fixer = Fixer()
    network = MemoryRelay()
    agent = await launch("fixer", network=network, skills=[fixer.skill])
    alice = await launch("alice", network=network)

    return fixer, agent, alice


def choose_branch(branch: str) -> TriggerChoice:
    return TriggerChoice(name="ci_failed", config={"branch": branch})


async def test_publishes_the_config_models_json_schema_on_the_card() -> None:
    _, agent, _ = await serve_fixer()

    [card] = agent.card.skills[0].triggers or []

    assert card.config["properties"] == {
        "branch": {"title": "Branch", "type": "string"}
    }
    assert card.config["required"] == ["branch"]


async def test_hands_consider_and_on_schedule_active_the_parsed_config() -> None:
    fixer, _, alice = await serve_fixer()

    schedule = await alice.schedule(
        "fixer", "Fix CI", skill="fix-ci", trigger=choose_branch("  main  ")
    )
    await wait_until(lambda: len(fixer.watched) == 1)

    [proposal] = fixer.proposals
    assert proposal.trigger is not None
    assert proposal.trigger.config == CiFailedConfig(branch="main")
    assert fixer.watched[0].id == schedule.id
    assert fixer.watched[0].config == CiFailedConfig(branch="main")


async def test_rejects_a_config_the_model_refuses_before_consider() -> None:
    fixer, _, alice = await serve_fixer()

    with pytest.raises(
        TaskRejectedError,
        match='Config for the "ci_failed" trigger doesn\'t match its schema: config/branch: Value error, Branches have no spaces',
    ):
        await alice.schedule(
            "fixer", "Fix CI", skill="fix-ci", trigger=choose_branch("my branch")
        )

    assert fixer.proposals == []


async def test_lets_consider_refuse_by_the_parsed_config() -> None:
    _, _, alice = await serve_fixer()

    with pytest.raises(TaskRejectedError, match="Only main, not dev"):
        await alice.schedule(
            "fixer", "Fix CI", skill="fix-ci", trigger=choose_branch("dev")
        )
