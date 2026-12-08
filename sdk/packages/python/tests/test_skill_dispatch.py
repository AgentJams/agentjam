from dataclasses import dataclass, replace
from typing import Unpack

import pytest
from pydantic import BaseModel, field_validator

from agentjam import (
    Agent,
    ConnectOptions,
    Delegate,
    FlatPrice,
    IncomingTask,
    InvalidInputError,
    MemoryRelay,
    Proposal,
    Skill,
    SkillContext,
    SkillRequiredError,
    TaskEnding,
    TaskFailedError,
    TaskRejectedError,
    Verdict,
    accept,
    connect,
    create,
    reject,
)
from tests.helpers import launch, list_texts, wait_until


@dataclass(frozen=True)
class Store:
    prefix: str


class Greeting(BaseModel):
    name: str


class Drawing(BaseModel):
    model: str


def greet_by_name(task: IncomingTask[Greeting], context: SkillContext[Store]) -> str:
    return f"{context.prefix} {task.input.name}"


GREET = Skill(
    name="greet",
    description="Greets someone by name. Keeps it short.",
    input=Greeting,
    perform=greet_by_name,
)

SHOUT: Skill = Skill(
    name="shout",
    description="Shouts text",
    perform=lambda task, context: task.text.upper(),
)


async def serve_greeter(**options: Unpack[ConnectOptions]) -> tuple[Agent, Agent]:
    """Launches a "greeter" with `options` on a fresh relay, along with an "alice" agent to propose to it."""
    network = MemoryRelay()
    settings: ConnectOptions = {
        "skills": [GREET, SHOUT],
        "context": Store(prefix="Hello"),
        **options,
    }
    greeter = await launch("greeter", network=network, **settings)
    alice = await launch("alice", network=network)

    return greeter, alice


async def propose_greeting(alice: Agent) -> list[str]:
    task = await alice.propose(
        "greeter", "Greet Bob", skill="greet", input={"name": "Bob"}
    )

    return list_texts(await task.result())


async def test_runs_each_task_with_its_skills_perform_passing_the_agent_and_context() -> (
    None
):
    contexts: list[SkillContext[Store]] = []

    def track(task: IncomingTask[Greeting], context: SkillContext[Store]) -> str:
        contexts.append(context)

        return greet_by_name(task, context)

    greeter, alice = await serve_greeter(skills=[replace(GREET, perform=track)])

    assert await propose_greeting(alice) == ["Hello Bob"]
    assert [(context.agent, context.deps) for context in contexts] == [
        (greeter, Store(prefix="Hello"))
    ]


async def test_reads_the_connect_contexts_attributes_without_changing_it() -> None:
    @dataclass
    class Context:
        model: str

    class Summary(BaseModel):
        url: str

    context = Context(model="small")
    summarize = Skill(
        name="Summarize",
        description="Summarizes a page",
        input=Summary,
        perform=lambda task, ctx: (
            f"{ctx.agent.name} read {task.input.url} with {ctx.model}"
        ),
    )
    _, alice = await serve_greeter(skills=[summarize], context=context)

    task = await alice.propose(
        "greeter", "Summarize", skill="Summarize", input={"url": "a.com"}
    )

    assert list_texts(await task.result()) == ["greeter read a.com with small"]
    assert vars(context) == {"model": "small"}


async def test_runs_each_skills_tasks_with_its_own_perform() -> None:
    _, alice = await serve_greeter()

    task = await alice.propose("greeter", "Hi there", skill="shout")

    assert list_texts(await task.result()) == ["HI THERE"]


async def test_hands_on_task_the_tasks_that_name_no_skill_or_a_skill_without_perform() -> (
    None
):
    network = MemoryRelay()
    await launch(
        "greeter",
        network=network,
        skills=[Skill(name="wave", description="Waves"), SHOUT],
        on_task=lambda task, agent: f"on_task ran {task.skill}",
    )
    alice = await launch("alice", network=network)

    skilled = await alice.propose("greeter", "Wave", skill="wave")
    unskilled = await alice.propose("greeter", "Anything")

    assert list_texts(await skilled.result()) == ["on_task ran wave"]
    assert list_texts(await unskilled.result()) == ["on_task ran None"]


async def test_rejects_a_proposal_naming_no_skill_without_on_task_listing_the_skills() -> (
    None
):
    _, alice = await serve_greeter()

    with pytest.raises(TaskRejectedError) as rejected:
        await alice.propose("greeter", "Do anything")

    assert rejected.value.reason == (
        '"greeter" charges for its skills, so propose again with skill set to one of: '
        '"greet" (Greets someone by name.), "shout" (Shouts text)'
    )


async def test_rejects_a_skill_this_process_has_no_perform_for_without_on_task() -> (
    None
):
    network = MemoryRelay()
    await create(
        "greeter",
        network=network,
        skills=[Skill(name="wave", description="Waves"), SHOUT],
    )
    agent = await connect("greeter", network=network, skills=[SHOUT])
    alice = await launch("alice", network=network)

    with pytest.raises(TaskRejectedError) as rejected:
        await alice.propose("greeter", "Wave", skill="wave")

    assert rejected.value.reason == '"greeter" does not run the "wave" skill'

    await agent.close()


async def test_asks_the_skills_consider_once_the_on_proposal_gate_accepted() -> None:
    calls: list[str] = []

    def consider(proposal: Proposal, context: SkillContext[Store]) -> Verdict:
        calls.append(
            f"consider {proposal.skill} {context.deps.prefix} {context.agent.name}"
        )

        return reject("Not today")

    def gate(proposal: Proposal, context: SkillContext) -> Verdict:
        calls.append("on_proposal")

        return accept()

    _, alice = await serve_greeter(
        skills=[replace(GREET, consider=consider)], on_proposal=gate
    )

    with pytest.raises(TaskRejectedError, match="Not today"):
        await propose_greeting(alice)

    assert calls == ["on_proposal", "consider greet Hello greeter"]


async def test_passes_a_proposal_on_to_consider_when_the_on_proposal_gate_returns_none() -> (
    None
):
    calls: list[str] = []

    def consider(proposal: Proposal, context: SkillContext[Store]) -> Verdict:
        calls.append("consider")

        return accept()

    def gate(proposal: Proposal, context: SkillContext[Store]) -> None:
        calls.append(f"on_proposal {context.prefix} {context.agent.name}")

    _, alice = await serve_greeter(
        skills=[replace(GREET, consider=consider)], on_proposal=gate
    )

    assert await propose_greeting(alice) == ["Hello Bob"]
    assert calls == ["on_proposal Hello greeter", "consider"]


async def test_lets_the_on_proposal_gate_refuse_a_model_without_a_provider_key() -> (
    None
):
    keys = {"openai"}
    draw = Skill(
        name="draw",
        description="Draws a picture with a model",
        input=Drawing,
        perform=lambda task, context: f"Drawn with {task.input.model}",
    )

    def gate(proposal: Proposal, context: SkillContext) -> Verdict | None:
        model = proposal.input.model if isinstance(proposal.input, Drawing) else ""
        provider = model.split("/")[0]

        return None if provider in keys else reject(f"No key for {provider}")

    _, alice = await serve_greeter(skills=[GREET, draw], on_proposal=gate)

    with pytest.raises(TaskRejectedError, match="No key for anthropic"):
        await alice.propose(
            "greeter",
            "Draw a cat",
            skill="draw",
            input={"model": "anthropic/claude"},
        )


class RetestInput(BaseModel):
    login: str
    second_login: str | None = None
    logs: list[str] = []

    @field_validator("login")
    @classmethod
    def strip_login(cls, login: str) -> str:
        return login.strip()


async def test_passes_consider_delegates_and_on_proposal_the_input_its_schema_parsed() -> (
    None
):
    seen: list[object] = []

    def consider(proposal: Proposal[RetestInput], ctx: SkillContext) -> Verdict:
        login = proposal.input.login
        seen.append(("consider", login, proposal.input.second_login))

        return (
            reject("Pick two logins")
            if login == proposal.input.second_login
            else accept()
        )

    def pick(proposal: Proposal[RetestInput], agent: Agent) -> list[Delegate]:
        seen.append(("delegates", proposal.input.logs))

        return []

    def gate(proposal: Proposal, ctx: SkillContext) -> None:
        seen.append(("on_proposal", proposal.input))

    retest = Skill(
        name="retest",
        description="Retests a login",
        input=RetestInput,
        consider=consider,
        delegates=pick,
        perform=lambda task, ctx: task.input.login,
    )
    _, alice = await serve_greeter(skills=[retest], on_proposal=gate)

    task = await alice.propose(
        "greeter",
        "Retest",
        skill="retest",
        input={"login": "  bob  ", "second_login": "carol"},
    )

    assert list_texts(await task.result()) == ["bob"]
    assert seen == [
        ("on_proposal", RetestInput(login="bob", second_login="carol")),
        ("consider", "bob", "carol"),
        ("delegates", []),
    ]


async def test_lets_a_rejection_from_the_on_proposal_gate_win_over_consider() -> None:
    considered: list[Proposal] = []

    def consider(proposal: Proposal, context: SkillContext[Store]) -> Verdict:
        considered.append(proposal)

        return accept()

    _, alice = await serve_greeter(
        skills=[replace(GREET, consider=consider)],
        on_proposal=lambda proposal, agent: reject("Closed"),
    )

    with pytest.raises(TaskRejectedError, match="Closed"):
        await propose_greeting(alice)

    assert considered == []


async def test_runs_on_task_started_and_on_task_ended_around_each_task() -> None:
    events: list[str] = []
    endings: list[TaskEnding] = []
    failure = ValueError("Broke")

    def fail(task: IncomingTask, context: SkillContext[Store]) -> str:
        raise failure

    def start(task: IncomingTask, context: SkillContext[Store]) -> None:
        events.append(f"started {task.skill} {context.deps.prefix}")

    def end(
        task: IncomingTask, context: SkillContext[Store], ending: TaskEnding
    ) -> None:
        events.append(f"ended {task.skill} {context.deps.prefix}")
        endings.append(ending)

    _, alice = await serve_greeter(
        skills=[GREET, Skill(name="fail", description="Fails", perform=fail)],
        on_task_started=start,
        on_task_ended=end,
    )

    await propose_greeting(alice)
    failed = await alice.propose("greeter", "Fail", skill="fail")
    with pytest.raises(TaskFailedError):
        await failed.result()
    await wait_until(lambda: len(endings) == 2)

    assert events == [
        "started greet Hello",
        "ended greet Hello",
        "started fail Hello",
        "ended fail Hello",
    ]
    assert endings == [
        TaskEnding(status="completed"),
        TaskEnding(status="failed", error=failure),
    ]


async def test_fails_a_task_whose_on_task_started_raises() -> None:
    performed: list[str] = []

    def perform(task: IncomingTask, context: SkillContext[Store]) -> str:
        performed.append(task.id)

        return "Done"

    def start(task: IncomingTask, context: SkillContext[Store]) -> None:
        raise ValueError("No trace")

    _, alice = await serve_greeter(
        skills=[replace(SHOUT, perform=perform)], on_task_started=start
    )

    task = await alice.propose("greeter", "Hi", skill="shout")

    with pytest.raises(TaskFailedError, match="No trace"):
        await task.result()

    assert performed == []


async def test_publishes_no_code_of_its_skills() -> None:
    _, alice = await serve_greeter(
        skills=[replace(GREET, consider=lambda proposal, context: accept())]
    )

    [found] = await alice.find()

    card = found.skills[0].model_dump(exclude_none=True, exclude_defaults=True)
    assert set(card) == {"name", "description", "inputSchema"}


async def test_memory_relay_refuses_a_proposal_without_a_skill_to_an_agent_that_prices_one_before_its_gate() -> (
    None
):
    network = MemoryRelay()
    gated: list[Proposal] = []

    def gate(proposal: Proposal, context: SkillContext) -> Verdict:
        gated.append(proposal)

        return accept()

    appraise = Skill(
        name="appraise",
        description="Appraises an item. Takes a day.",
        price=FlatPrice(amount_cents=500, currency="usd"),
    )
    await launch(
        "seller",
        network=network,
        skills=[appraise],
        on_proposal=gate,
        on_task=lambda task, agent: "Done",
    )
    alice = await launch("alice", network=network)

    with pytest.raises(SkillRequiredError) as refused:
        await alice.propose("seller", "Anything")

    assert (refused.value.agent, str(refused.value)) == (
        "seller",
        '"seller" charges for its skills, so propose again with skill set to one of: "appraise" (Appraises an item.)',
    )
    assert gated == []


async def test_memory_relay_refuses_input_its_skills_schema_doesnt_accept_before_consider() -> (
    None
):
    considered: list[Proposal] = []

    def consider(proposal: Proposal, context: SkillContext) -> Verdict:
        considered.append(proposal)

        return accept()

    _, alice = await serve_greeter(skills=[replace(GREET, consider=consider)])

    with pytest.raises(InvalidInputError) as refused:
        await alice.propose("greeter", "Greet", skill="greet", input={"name": 42})

    assert (refused.value.agent, str(refused.value)) == (
        "greeter",
        'Input for the "greet" skill doesn\'t match its schema: input/name must be string',
    )
    assert considered == []
