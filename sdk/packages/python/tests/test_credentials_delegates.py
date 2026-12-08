import asyncio
import logging
from collections.abc import Iterator
from typing import Any, Literal

import httpx
import pytest
from pydantic import BaseModel

from agentjam import (
    ActionRequest,
    Agent,
    AgentJamError,
    Delegate,
    DelegatePicker,
    IncomingTask,
    Proposal,
    Schedule,
    Skill,
    SkillContext,
    Verdict,
    reject,
)
from agentjam._protocol import RequireEnvelope
from tests.credentials import (
    CALENDAR,
    DAILY,
    FakeGoogle,
    approve,
    chain,
    construct_copy,
    construct_digest,
    construct_google,
    delegate,
    mock_google,
    read_first_run,
    read_text,
    relay_to,
    setup,
)
from tests.helpers import flush, launch, start_first_runs_right_away, wait_until
from tests.scripted_relay import ScriptedRelay


@pytest.fixture(autouse=True)
def google_api() -> Iterator[FakeGoogle]:
    start_first_runs_right_away()

    with mock_google() as fake:
        yield fake


class DigestInput(BaseModel):
    source: Literal["mail", "notes"]


class SourcePicker:
    """Picks "inbox" for proposals sourced from mail, and nothing for any other source, recording each proposal."""

    def __init__(self) -> None:
        self.proposals: list[Proposal[DigestInput]] = []

    def __call__(self, proposal: Proposal[DigestInput], agent: Agent) -> list[Delegate]:
        self.proposals.append(proposal)
        is_mail = proposal.input.source == "mail"

        return [Delegate(agent="inbox", skill="inbox")] if is_mail else []


def construct_picking_digest(delegates: DelegatePicker[DigestInput]) -> Skill[Any, Any]:
    """Returns a "digest" skill that hands off to whichever delegates `delegates` picks from the proposal's source."""
    return construct_digest(delegates=delegates, input=DigestInput)


async def schedule_from(requester: Agent, source: str) -> Schedule:
    return await requester.schedule(
        "planner", "Daily digest", skill="digest", cron=DAILY, input={"source": source}
    )


def list_requirements(relay: ScriptedRelay, sender: str) -> list[RequireEnvelope]:
    return [
        sent
        for sent in relay.sent
        if isinstance(sent, RequireEnvelope) and sent.sender == sender
    ]


async def propose_digest(requester: Agent) -> Any:
    return await requester.propose("planner", "Digest today", skill="digest")


async def test_asks_the_human_to_connect_a_delegates_account_before_the_schedules_first_run() -> (
    None
):
    started = await delegate()

    scheduled = await started.schedule()
    first_result = read_first_run(scheduled)
    request = await started.next()
    await flush()
    copied = construct_copy(request.actions[0], "planner")

    assert request == ActionRequest(
        peer="planner", proposal_id=scheduled.id, actions=[copied]
    )
    assert scheduled.actions == [copied]
    assert started.started == []

    await started.google.callback(approve(request))

    assert read_text(await first_result) == "Token access-1"
    assert scheduled.actions == []
    assert len(started.requests) == 1

    await scheduled.end()


async def test_keeps_a_delegates_action_pending_once_the_human_connects_the_executors_own() -> (
    None
):
    own = construct_google([CALENDAR])
    started = await delegate(skills=[construct_digest(connections=[own])])

    scheduled = await started.schedule()
    [own_action, copied] = (await started.next()).actions
    state = httpx.URL(own_action.url).params["state"]
    await own.callback(f"/oauth/callback?code=code-1&state={state}")
    await flush()

    assert copied.origin is not None
    assert copied.origin.executor == "inbox"
    assert scheduled.actions == [copied]

    await scheduled.end()


async def test_asks_for_nothing_when_the_humans_grant_already_covers_the_delegate() -> (
    None
):
    started = await delegate()
    direct = await started.requester.propose("inbox", "Summarize", skill="inbox")
    await started.google.callback(approve(await started.next()))
    await direct.result()

    scheduled = await started.schedule()
    first_result = read_first_run(scheduled)

    assert scheduled.actions == []
    assert read_text(await first_result) == "Token access-1"
    assert len(started.requests) == 1

    await scheduled.end()


async def test_warns_when_the_delegate_revokes_the_grant_once_nothing_uses_it(
    caplog: pytest.LogCaptureFixture,
) -> None:
    started = await delegate(construct_google(revoke_on_end=True))

    with caplog.at_level(logging.WARNING, logger="agentjam"):
        scheduled = await started.schedule()

    assert (
        '"inbox" prepares the "inbox" skill for planner, but its google connection revokes each grant'
        in caplog.text
    )

    await scheduled.end()


async def test_accepts_the_schedule_without_a_delegate_that_cant_prepare_reporting_why() -> (
    None
):
    errors: list[BaseException] = []
    started = await delegate(to="ghost", on_error=errors.append)

    scheduled = await started.schedule()

    assert scheduled.actions == []
    assert len(errors) == 1
    assert isinstance(errors[0], AgentJamError)

    await scheduled.end()


async def test_asks_for_a_delegates_account_once_a_one_off_task_of_the_skill_is_proposed_starting_it_at_once() -> (
    None
):
    started = await delegate()

    task = await propose_digest(started.requester)
    actions = task.actions
    request = await started.next()
    await wait_until(lambda: len(list_requirements(started.relay, "inbox")) == 2)

    assert actions == [construct_copy(actions[0], "planner")]
    assert request == ActionRequest(
        peer="planner", proposal_id=task.id, actions=actions
    )
    assert len({action.url for action in task.actions}) == 1
    assert started.started != []

    await started.google.callback(approve(request))

    assert read_text(await task.result()) == "Token access-1"
    assert len(started.requests) == 1


async def test_asks_for_a_nested_delegates_account_at_the_root_which_connects_every_task_down_the_chain() -> (
    None
):
    started = await chain()

    task = await propose_digest(started.requester)
    actions = task.actions
    request = await started.next()
    copied = construct_copy(request.actions[0], "router")

    assert actions == [copied]
    assert request == ActionRequest(
        peer="planner", proposal_id=task.id, actions=[copied]
    )

    await started.google.callback(approve(request))

    assert read_text(await task.result()) == "Token access-1"
    assert len(started.requests) == 1


async def test_starts_a_schedule_only_once_a_nested_delegates_account_is_connected() -> (
    None
):
    started = await chain()

    scheduled = await started.requester.schedule(
        "planner", "Daily digest", skill="digest", cron=DAILY
    )
    first_result = read_first_run(scheduled)
    request = await started.next()

    assert scheduled.actions == [construct_copy(request.actions[0], "router")]

    await started.google.callback(approve(request))

    assert read_text(await first_result) == "Token access-1"
    assert len(started.requests) == 1

    await scheduled.end()


async def test_asks_for_the_accounts_of_the_delegates_it_picks_from_a_schedules_input_before_the_first_run() -> (
    None
):
    pick = SourcePicker()
    started = await delegate(skills=[construct_picking_digest(pick)])

    scheduled = await schedule_from(started.requester, "mail")
    first_result = read_first_run(scheduled)
    request = await started.next()

    assert [(each.sender, each.input) for each in pick.proposals] == [
        ("alice", DigestInput(source="mail"))
    ]
    assert scheduled.actions == [construct_copy(request.actions[0], "planner")]

    await started.google.callback(approve(request))

    assert read_text(await first_result) == "Token access-1"
    assert len(started.requests) == 1

    await scheduled.end()


async def test_starts_a_schedule_at_once_when_it_picks_no_delegates_for_it() -> None:
    started = await delegate(
        skills=[construct_picking_digest(SourcePicker())],
        on_task=lambda task, agent: "Digested your notes",
    )

    scheduled = await schedule_from(started.requester, "notes")
    first_result = read_first_run(scheduled)

    assert scheduled.actions == []
    assert read_text(await first_result) == "Digested your notes"
    assert started.requests == []

    await scheduled.end()


async def test_picks_none_for_a_proposal_on_proposal_rejects() -> None:
    pick = SourcePicker()

    def refuse(proposal: Proposal, context: SkillContext) -> Verdict:
        return reject("Busy")

    started = await delegate(
        skills=[construct_picking_digest(pick)], on_proposal=refuse
    )

    with pytest.raises(AgentJamError, match="Busy"):
        await schedule_from(started.requester, "mail")

    assert pick.proposals == []


async def test_fails_a_proposal_whose_delegates_it_cant_pick_telling_the_requester_why() -> (
    None
):
    def pick(proposal: Proposal, agent: Agent) -> list[Delegate]:
        raise RuntimeError("No routes today")

    started = await delegate(skills=[construct_picking_digest(pick)])

    with pytest.raises(AgentJamError, match="No routes today"):
        await schedule_from(started.requester, "mail")


async def test_prepares_none_below_a_skill_that_picks_them_asking_for_them_once_the_work_reaches_it() -> (
    None
):
    picked: list[Proposal] = []

    def pick(proposal: Proposal, agent: Agent) -> list[Delegate]:
        picked.append(proposal)

        return [Delegate(agent="inbox", skill="inbox")]

    started = await chain(delegates=pick)

    task = await propose_digest(started.requester)

    assert task.actions == []

    request = await started.next()

    assert len(picked) == 1
    assert request.actions == [construct_copy(request.actions[0], "router")]

    await started.google.callback(approve(request))

    assert read_text(await task.result()) == "Token access-1"
    assert len(started.requests) == 1


async def test_asks_for_the_accounts_of_the_delegates_a_running_task_prepares_so_it_hands_off_later_without_asking_again() -> (
    None
):
    connected = asyncio.Event()
    started = await setup()
    handoff = relay_to("inbox", "inbox")

    async def plan(task: IncomingTask, agent: Agent) -> Any:
        await task.prepare([Delegate(agent="inbox", skill="inbox")])
        await connected.wait()

        return await handoff(task, agent)

    await launch("planner", network=started.relay, on_task=plan)

    task = await started.requester.propose("planner", "Plan my week")
    request = await started.next()

    assert request == ActionRequest(
        peer="planner",
        proposal_id=task.id,
        actions=[construct_copy(request.actions[0], "planner")],
    )

    await started.google.callback(approve(request))
    connected.set()

    assert read_text(await task.result()) == "Token access-1"
    assert len(started.requests) == 1
