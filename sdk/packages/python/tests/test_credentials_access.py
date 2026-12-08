import asyncio
import contextlib
from collections.abc import Iterator
from typing import Any

import pytest

from agentjam import (
    ActionRequest,
    Agent,
    AgentJamError,
    DeclaredConnection,
    IncomingTask,
    ProposalAction,
)
from agentjam._tasks import access
from tests.credentials import (
    CALENDAR,
    DAILY,
    GMAIL,
    FakeGoogle,
    Setup,
    approve,
    await_first_run,
    construct_copy,
    construct_digest,
    construct_google,
    construct_inbox_skill,
    mock_google,
    propose_inbox,
    read_first_run,
    read_text,
    read_url,
    relay_to,
    schedule_inbox,
    setup,
)
from tests.helpers import launch, start_first_runs_right_away
from tests.sources import ConnectedSource

REASON = "Give the app access to acme/api"

SETTINGS_URL = "https://github.com/settings/installations/1"

CONSENT_REASON = "Grant every permission the link asks for"

GITHUB = ConnectedSource("github", ["repo"])


@pytest.fixture(autouse=True)
def google_api() -> Iterator[FakeGoogle]:
    start_first_runs_right_away()

    with mock_google() as fake:
        yield fake


class Verifier:
    """Answers each access check with the next of `answers`, repeating the last, and counts the checks."""

    def __init__(self, *answers: bool) -> None:
        self._answers = answers
        self.checks = 0

    def __call__(self) -> bool:
        self.checks += 1

        return self._answers[min(self.checks, len(self._answers)) - 1]


async def setup_requiring(
    verify: Verifier, url: str | None = None, **skill: Any
) -> Setup:
    """Sets up an "inbox" executor whose tasks connect, then require `REASON` until `verify` passes."""
    google = construct_google()

    async def perform(task: IncomingTask, agent: Agent) -> str:
        await task.credentials(google)
        await task.require_access(google, reason=REASON, verify=verify, url=url)

        return "Done"

    return await setup(
        google, skills=[construct_inbox_skill(google, **skill)], on_task=perform
    )


async def capture_refusal(
    task: IncomingTask,
    refusal: asyncio.Future[BaseException],
    connection: DeclaredConnection,
) -> str:
    try:
        await task.require_access(
            connection, reason=REASON, verify=lambda: True, url=SETTINGS_URL
        )
    except AgentJamError as error:
        refusal.set_result(error)

    return "Done"


async def test_holds_the_task_until_its_human_fixes_access_through_a_fresh_link_then_goes_on() -> (
    None
):
    started = await setup_requiring(Verifier(True))

    task = await propose_inbox(started.requester)
    first = await started.next()
    await started.google.callback(approve(first))
    request = await started.next()
    required = ProposalAction(
        kind="oauth", provider="google", url=str(read_url(request)), reason=REASON
    )

    assert request == ActionRequest(
        peer="inbox", proposal_id=task.id, actions=[required]
    )
    assert read_url(request) != read_url(first)
    assert task.actions == [required]

    await started.google.callback(approve(request, "code=code-2"))

    assert read_text(await task.result()) == "Done"
    assert task.actions == []


async def test_asks_again_with_a_new_link_when_the_human_comes_back_without_fixing_access() -> (
    None
):
    verify = Verifier(False, True)
    started = await setup_requiring(verify)

    task = await propose_inbox(started.requester)
    await started.google.callback(approve(await started.next()))
    second = await started.next()
    await started.google.callback(approve(second, "code=code-2"))
    third = await started.next()

    assert [(each.provider, each.reason) for each in third.actions] == [
        ("google", REASON)
    ]
    assert read_url(third) != read_url(second)

    await started.google.callback(approve(third, "code=code-3"))

    assert read_text(await task.result()) == "Done"
    assert verify.checks == 2


async def test_checks_on_its_own_for_access_granted_away_from_the_link_it_gave(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(access, "FIRST_ACCESS_CHECK", 0.01)
    verify = Verifier(False, True)
    started = await setup_requiring(verify, SETTINGS_URL)

    task = await propose_inbox(started.requester)
    await started.google.callback(approve(await started.next()))
    request = await started.next()

    assert request.actions == [
        ProposalAction(kind="oauth", provider="google", url=SETTINGS_URL, reason=REASON)
    ]
    assert read_text(await task.result()) == "Done"
    assert verify.checks == 2
    assert task.actions == []


async def test_stops_waiting_on_access_once_its_requester_cancels_the_task() -> None:
    verify = Verifier(False)
    started = await setup_requiring(verify, SETTINGS_URL)

    task = await propose_inbox(started.requester)
    await started.google.callback(approve(await started.next()))
    await started.next()
    await task.cancel("Not anymore")

    with pytest.raises(AgentJamError, match="Not anymore"):
        await task.result()

    assert verify.checks == 0


async def test_refuses_access_to_a_provider_the_skill_doesnt_declare() -> None:
    refusal: asyncio.Future[BaseException] = asyncio.get_running_loop().create_future()
    started = await setup(
        on_task=lambda task, agent: capture_refusal(task, refusal, GITHUB)
    )

    task = await propose_inbox(started.requester)
    await started.google.callback(approve(await started.next()))

    assert str(await refusal) == 'The "inbox" skill declares no github connection'
    assert read_text(await task.result()) == "Done"


async def test_needs_a_url_for_a_connection_that_cant_link_to_its_access_settings() -> (
    None
):
    refusal: asyncio.Future[BaseException] = asyncio.get_running_loop().create_future()
    vault = ConnectedSource("team", {"default": []})

    async def perform(task: IncomingTask, agent: Agent) -> str:
        try:
            await task.require_access(vault, reason=REASON, verify=lambda: True)
        except AgentJamError as error:
            refusal.set_result(error)

        return "Done"

    started = await setup(skills=[construct_inbox_skill(vault)], on_task=perform)

    await propose_inbox(started.requester)

    assert str(await refusal) == (
        "The team connection can't link to its access settings, so require_access() needs a url"
    )


async def test_reaches_the_human_through_the_agent_they_delegated_to_from_an_agent_the_task_went_on_to() -> (
    None
):
    planner_heard: list[ActionRequest] = []
    started = await setup_requiring(Verifier(True))
    await launch(
        "planner",
        network=started.relay,
        on_action_required=lambda request, agent: planner_heard.append(request),
        on_task=relay_to("inbox", "inbox"),
    )

    planned = await started.requester.propose("planner", "Plan my week")
    await started.google.callback(approve(await started.next()))
    request = await started.next()

    assert request == ActionRequest(
        peer="planner",
        proposal_id=planned.id,
        actions=[construct_copy(request.actions[0], "planner", REASON)],
    )

    await started.google.callback(approve(request, "code=code-2"))

    assert read_text(await planned.result()) == "Done"
    assert planned.actions == []
    assert planner_heard == []


async def test_holds_a_run_until_its_human_fixes_access_through_its_schedules_connection_then_goes_on() -> (
    None
):
    started = await setup_requiring(Verifier(True))

    schedule = await schedule_inbox(started.requester)
    first_run = await_first_run(schedule)
    await started.google.callback(approve(await started.next()))
    request = await started.next()
    run = await first_run

    assert request == ActionRequest(
        peer="inbox",
        proposal_id=run.id,
        actions=[
            ProposalAction(
                kind="oauth",
                provider="google",
                url=str(read_url(request)),
                reason=REASON,
            )
        ],
    )
    assert run.actions == request.actions

    await started.google.callback(approve(request, "code=code-2"))

    assert read_text(await run.result()) == "Done"
    assert run.actions == []


async def test_asks_a_runs_human_again_at_a_new_link_when_they_come_back_without_fixing_access() -> (
    None
):
    started = await setup_requiring(Verifier(False, True))

    schedule = await schedule_inbox(started.requester)
    first_run = await_first_run(schedule)
    await started.google.callback(approve(await started.next()))
    second = await started.next()
    await started.google.callback(approve(second, "code=code-2"))
    third = await started.next()
    run = await first_run

    assert third.proposal_id == run.id
    assert [(each.provider, each.reason) for each in third.actions] == [
        ("google", REASON)
    ]
    assert read_url(third) != read_url(second)

    await started.google.callback(approve(third, "code=code-3"))

    assert read_text(await run.result()) == "Done"


async def test_reaches_a_runs_human_through_the_agent_they_delegated_to_never_the_agent_that_scheduled_it() -> (
    None
):
    planner_heard: list[ActionRequest] = []
    prepared = asyncio.Event()
    started = await setup_requiring(Verifier(True))

    async def plan(task: IncomingTask, agent: Agent) -> str | None:
        await prepared.wait()
        schedule = await agent.schedule("inbox", task.text, skill="inbox", cron=DAILY)

        return read_text(await read_first_run(schedule))

    await launch(
        "planner",
        network=started.relay,
        skills=[construct_digest()],
        on_action_required=lambda request, agent: planner_heard.append(request),
        on_task=plan,
    )

    planned = await started.requester.propose("planner", "Plan my week", skill="digest")
    await started.google.callback(approve(await started.next()))
    prepared.set()
    request = await started.next()

    assert request == ActionRequest(
        peer="planner",
        proposal_id=planned.id,
        actions=[construct_copy(request.actions[0], "planner", REASON)],
    )

    await started.google.callback(approve(request, "code=code-2"))

    assert read_text(await planned.result()) == "Done"
    assert planner_heard == []


async def test_asks_the_human_again_at_a_new_link_then_runs_the_task_once_they_grant_every_scope(
    google_api: FakeGoogle,
) -> None:
    started = await setup(construct_google([GMAIL, CALENDAR]))

    task = await propose_inbox(started.requester)
    first = await started.next()
    google_api.grant_only(GMAIL)
    with contextlib.suppress(AgentJamError):
        await started.google.callback(approve(first))
    again = await started.next()

    assert again == ActionRequest(
        peer="inbox",
        proposal_id=task.id,
        actions=[
            ProposalAction(
                kind="oauth",
                provider="google",
                url=str(read_url(again)),
                reason=CONSENT_REASON,
            )
        ],
    )
    assert read_url(again) != read_url(first)

    google_api.grant_only(f"{GMAIL} {CALENDAR}")
    await started.google.callback(approve(again, "code=code-2"))

    assert read_text(await task.result()) == "Token access-1"


async def test_asks_again_for_a_schedule_which_starts_once_the_human_grants_every_scope(
    google_api: FakeGoogle,
) -> None:
    started = await setup(construct_google([GMAIL, CALENDAR]))

    schedule = await schedule_inbox(started.requester)
    first_result = read_first_run(schedule)
    google_api.grant_only(GMAIL)
    with contextlib.suppress(AgentJamError):
        await started.google.callback(approve(await started.next()))
    again = await started.next()

    assert (again.peer, again.proposal_id) == ("inbox", schedule.id)
    assert [(each.provider, each.reason) for each in again.actions] == [
        ("google", CONSENT_REASON)
    ]
    assert schedule.actions == again.actions

    google_api.grant_only(f"{GMAIL} {CALENDAR}")
    await started.google.callback(approve(again, "code=code-2"))

    assert read_text(await first_result) == "Token access-1"
    assert schedule.actions == []

    await schedule.end()


async def test_asks_again_for_the_run_that_required_access_not_its_schedule(
    google_api: FakeGoogle,
) -> None:
    google = construct_google([GMAIL, CALENDAR])

    async def perform(task: IncomingTask, agent: Agent) -> str:
        await task.require_access(
            google, reason="Pick the Q3 report", verify=lambda: True
        )

        return "Done"

    started = await setup(
        google, skills=[construct_inbox_skill(google)], on_task=perform
    )

    schedule = await schedule_inbox(started.requester)
    first_run = await_first_run(schedule)
    await started.google.callback(approve(await started.next()))
    required = await started.next()
    google_api.grant_only(GMAIL)
    with contextlib.suppress(AgentJamError):
        await started.google.callback(approve(required, "code=code-2"))
    again = await started.next()
    run = await first_run

    assert (again.peer, again.proposal_id) == ("inbox", run.id)
    assert [(each.provider, each.reason) for each in again.actions] == [
        ("google", CONSENT_REASON)
    ]
    assert read_url(again) != read_url(required)

    google_api.grant_only(f"{GMAIL} {CALENDAR}")
    await started.google.callback(approve(again, "code=code-3"))

    assert read_text(await run.result()) == "Done"

    await schedule.end()
