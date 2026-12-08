import asyncio
import contextlib
import logging
from collections.abc import Awaitable, Callable, Iterator

import pytest

from agentjam import (
    Account,
    ActionRequest,
    Agent,
    AgentJamError,
    ConnectionCard,
    ConnectionHolder,
    IncomingTask,
    MemoryRelay,
    ProposalAction,
    Skill,
    SkillCard,
    SkillConnection,
    TaskRejectedError,
    Trigger,
    TriggerChoice,
    TriggerContext,
    TriggerSchedule,
)
from agentjam._connections import (
    AuthorizeRequest,
    ConnectionGrant,
    CredentialSource,
    OAuthConnection,
)
from agentjam._protocol import ConnectionRevokedEnvelope
from agentjam._types import ActionsEvent, ArtifactEvent
from tests.credentials import (
    CALENDAR,
    GMAIL,
    FakeGoogle,
    approve,
    await_first_run,
    construct_copy,
    construct_google,
    construct_inbox_skill,
    construct_reader,
    mock_google,
    propose_inbox,
    read_text,
    read_url,
    relay_to,
    schedule_inbox,
    setup,
)
from tests.helpers import (
    collect,
    flush,
    launch,
    start_first_runs_right_away,
    wait_until,
)
from tests.sources import AccountSource, ConnectedSource

GITHUB = ConnectedSource("github", ["repo"])


@pytest.fixture(autouse=True)
def google_api() -> Iterator[FakeGoogle]:
    start_first_runs_right_away()

    with mock_google() as fake:
        yield fake


async def wait_forever() -> None:
    await asyncio.get_running_loop().create_future()


def act_after_next_authorization(
    monkeypatch: pytest.MonkeyPatch,
    connection: OAuthConnection,
    act: Callable[[], Awaitable[None]],
) -> None:
    """Runs `act` once `connection` next authorizes a grant, while its agent still judges the proposal."""
    authorize = connection.authorize

    async def authorize_then_act(
        grant: ConnectionGrant, request: AuthorizeRequest | None = None
    ) -> str | None:
        monkeypatch.setattr(connection, "authorize", authorize)
        url = await authorize(grant, request)
        await act()

        return url

    monkeypatch.setattr(connection, "authorize", authorize_then_act)


async def test_advertises_each_connections_provider_and_scopes_but_nothing_else() -> (
    None
):
    started = await setup()

    [found] = await started.requester.find(skill="inbox")

    assert found.skills == [
        SkillCard(
            name="inbox",
            description="Summarizes your inbox",
            connections=[
                ConnectionCard(provider="google", scopes={"default": [GMAIL]})
            ],
        )
    ]


async def test_holds_a_task_until_the_human_connects_then_passes_it_a_token_and_keeps_the_grant(
    google_api: FakeGoogle,
) -> None:
    performed: list[IncomingTask] = []
    google = construct_google()
    read_token = construct_reader(google)

    async def perform(task: IncomingTask, agent: Agent) -> str:
        performed.append(task)

        return await read_token(task, agent)

    started = await setup(google, on_task=perform)

    task = await propose_inbox(started.requester)
    request = await started.next()
    await flush()

    assert (request.peer, request.proposal_id) == ("inbox", task.id)
    assert task.actions == [
        ProposalAction(kind="oauth", provider="google", url=request.actions[0].url)
    ]
    assert read_url(request).params["scope"] == f"{GMAIL} openid email"
    assert performed == []

    await started.google.callback(approve(request))

    assert read_text(await task.result()) == "Token access-1"
    assert task.actions == []

    await flush()

    assert google_api.count_revocations() == 0


async def test_keeps_the_link_open_once_connecting_fails_so_the_human_connects_the_task_there_again(
    google_api: FakeGoogle,
) -> None:
    started = await setup()
    google_api.respond({"error": "server_error"}, status=500)
    task = await propose_inbox(started.requester)
    request = await started.next()

    with pytest.raises(AgentJamError, match="server_error"):
        await started.google.callback(approve(request))

    google_api.answer = google_api.answer_google
    await started.google.callback(approve(request))

    assert read_text(await task.result()) == "Token access-1"


async def test_reuses_a_humans_grant_for_a_task_another_agent_delegates_on_their_behalf(
    google_api: FakeGoogle,
) -> None:
    started = await setup()
    await launch("planner", network=started.relay, on_task=relay_to("inbox", "inbox"))

    direct = await propose_inbox(started.requester)
    await started.google.callback(approve(await started.next()))
    await direct.result()

    planned = await started.requester.propose("planner", "Plan my week")

    assert read_text(await planned.result()) == "Token access-1"
    assert len(google_api.requests) == 1


async def test_asks_the_human_to_connect_for_an_agent_a_task_went_on_to_only_through_its_delegate() -> (
    None
):
    started = await setup()
    planner_heard: list[ActionRequest] = []
    await launch(
        "planner",
        network=started.relay,
        on_action_required=lambda request, agent: planner_heard.append(request),
        on_task=relay_to("inbox", "inbox"),
    )

    planned = await started.requester.propose("planner", "Plan my week")
    request = await started.next()
    copied = construct_copy(request.actions[0], "planner")

    assert request == ActionRequest(
        peer="planner", proposal_id=planned.id, actions=[copied]
    )
    assert planned.actions == [copied]

    await started.google.callback(approve(request))
    events = await collect(planned.events())

    assert events[:2] == [ActionsEvent(actions=[copied]), ActionsEvent(actions=[])]
    assert [type(event) for event in events[2:]] == [ArtifactEvent]
    assert planned.actions == []
    assert planner_heard == []


async def test_rejects_a_task_whose_human_denies_access_without_running_it() -> None:
    performed: list[IncomingTask] = []
    started = await setup(on_task=lambda task, agent: performed.append(task))

    task = await propose_inbox(started.requester)
    with contextlib.suppress(AgentJamError):
        await started.google.callback(
            approve(await started.next(), "error=access_denied")
        )

    with pytest.raises(
        TaskRejectedError, match=r"The human denied access \(access_denied\)"
    ):
        await task.result()

    assert performed == []


async def test_ends_a_schedule_whose_human_denies_access() -> None:
    started = await setup()

    schedule = await schedule_inbox(started.requester)
    with contextlib.suppress(AgentJamError):
        await started.google.callback(
            approve(await started.next(), "error=access_denied")
        )

    assert "The human denied access (access_denied)" in await schedule.ended()


async def test_starts_no_run_of_a_schedule_until_the_human_connects() -> None:
    runs: list[IncomingTask] = []
    google = construct_google()
    read_token = construct_reader(google)

    async def perform(task: IncomingTask, agent: Agent) -> str:
        runs.append(task)

        return await read_token(task, agent)

    started = await setup(google, on_task=perform)

    schedule = await schedule_inbox(started.requester)
    first_run = await_first_run(schedule)
    request = await started.next()
    await flush()

    assert request.proposal_id == schedule.id
    assert len(schedule.actions) == 1
    assert runs == []

    await started.google.callback(approve(request))
    first = await first_run

    assert read_text(await first.result()) == "Token access-1"
    assert [run.schedule_id for run in runs] == [schedule.id]
    assert schedule.actions == []

    await schedule.end()


async def test_activates_a_trigger_only_once_the_human_connects_so_it_can_use_the_token() -> (
    None
):
    token: asyncio.Future[str] = asyncio.get_running_loop().create_future()
    watched: list[TriggerSchedule] = []
    google = construct_google()

    async def watch(schedule: TriggerSchedule, context: TriggerContext) -> None:
        watched.append(schedule)
        token.set_result(await context.credentials(google))

    new_email = Trigger(
        description="An email arrives",
        config={"type": "object"},
        on_schedule_active=watch,
    )
    started = await setup(
        google,
        skills=[construct_inbox_skill(google, triggers={"new_email": new_email})],
    )

    schedule = await started.requester.schedule(
        "inbox",
        "Triage new mail",
        skill="inbox",
        trigger=TriggerChoice(name="new_email", config={}),
    )
    request = await started.next()
    await flush()

    assert watched == []

    await started.google.callback(approve(request))

    assert await token == "access-1"
    assert [(each.id, each.trigger) for each in watched] == [(schedule.id, "new_email")]

    await schedule.end()


async def test_starts_a_later_task_right_away_on_the_grant_the_human_already_approved() -> (
    None
):
    started = await setup()
    schedule = await schedule_inbox(started.requester)
    await started.google.callback(approve(await started.next()))

    task = await propose_inbox(started.requester)

    assert task.actions == []
    assert read_text(await task.result()) == "Token access-1"
    assert len(started.requests) == 1

    await schedule.end()


async def test_starts_a_task_whose_human_connects_at_the_link_it_joined_while_its_executor_still_judges_it(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    started = await setup()
    first = await propose_inbox(started.requester)
    request = await started.next()

    async def connect() -> None:
        await started.google.callback(approve(request))
        await flush()

    act_after_next_authorization(monkeypatch, started.google, connect)
    second = await propose_inbox(started.requester)

    async with asyncio.timeout(1):
        assert read_text(await first.result()) == "Token access-1"
        assert read_text(await second.result()) == "Token access-1"

    assert second.actions == []


async def test_asks_again_at_a_new_link_when_the_human_grants_too_few_scopes_at_the_link_a_task_joined_while_its_executor_still_judges_it(
    monkeypatch: pytest.MonkeyPatch, google_api: FakeGoogle
) -> None:
    started = await setup(construct_google([GMAIL, CALENDAR]))
    await propose_inbox(started.requester)
    request = await started.next()

    async def connect_partly() -> None:
        google_api.grant_only(GMAIL)
        with contextlib.suppress(AgentJamError):
            await started.google.callback(approve(request))

        await flush()

    act_after_next_authorization(monkeypatch, started.google, connect_partly)
    second = await propose_inbox(started.requester)
    await wait_until(lambda: second.actions[0].url != request.actions[0].url)

    assert second.actions[0].reason is not None


async def test_asks_the_human_again_for_a_skill_whose_scopes_the_grant_lacks(
    google_api: FakeGoogle,
) -> None:
    inbox = construct_google([GMAIL])
    planner = construct_google([CALENDAR])
    plans = Skill(name="planner", description="Plans your week", connections=[planner])
    started = await setup(inbox, skills=[construct_inbox_skill(inbox), plans])
    schedule = await schedule_inbox(started.requester)
    await inbox.callback(approve(await started.next()))
    google_api.respond({"access_token": "access-2", "scope": f"{GMAIL} {CALENDAR}"})

    task = await started.requester.propose("inbox", "Plan my week", skill="planner")
    request = await started.next()

    assert read_url(request).params["scope"] == f"{GMAIL} {CALENDAR} openid email"

    await planner.callback(approve(request))

    assert read_text(await task.result()) == "Token access-2"

    await schedule.end()


async def test_revokes_the_grant_with_the_provider_only_once_nothing_uses_it_with_revoke_on_end(
    google_api: FakeGoogle,
) -> None:
    started = await setup(construct_google(revoke_on_end=True))
    schedule = await schedule_inbox(started.requester)
    await started.google.callback(approve(await started.next()))
    task = await propose_inbox(started.requester)

    await task.result()
    await flush()

    assert google_api.count_revocations() == 0

    await schedule.end("Done")
    await flush()
    await flush()

    assert google_api.count_revocations() == 1
    with pytest.raises(AgentJamError, match="isn't connected"):
        await started.google.token(ConnectionHolder(requester="alice", id=schedule.id))


async def test_tells_the_requester_once_the_executor_revokes_a_grant_and_the_relay_ends_the_work_that_held_it() -> (
    None
):
    canceled = asyncio.Event()

    async def perform(task: IncomingTask, agent: Agent) -> str | None:
        if task.schedule_id:
            return "Summary"

        try:
            await wait_forever()
        except asyncio.CancelledError:
            canceled.set()
            raise

        return None

    started = await setup(on_task=perform)
    schedule = await schedule_inbox(started.requester)
    await started.google.callback(approve(await started.next()))
    task = await started.requester.propose("inbox", "Watch", skill="inbox")
    await flush()

    await started.google.revoke("guest:alice")
    await wait_until(
        lambda: any(
            isinstance(sent, ConnectionRevokedEnvelope)
            and (sent.to, sent.provider, sent.principal)
            == ("alice", "google", "guest:alice")
            for sent in started.relay.sent
        )
    )

    with pytest.raises(AgentJamError, match="The executor removed the connection"):
        await task.result()

    assert await schedule.ended() == "The executor removed the connection"

    async with asyncio.timeout(1):
        await canceled.wait()


async def test_fails_a_task_that_asks_for_credentials_its_skill_doesnt_declare() -> (
    None
):
    started = await setup(on_task=lambda task, agent: task.credentials(GITHUB))

    task = await propose_inbox(started.requester)
    await started.google.callback(approve(await started.next()))

    with pytest.raises(
        AgentJamError, match='The "inbox" skill declares no github connection'
    ):
        await task.result()


TEAM_SCOPES = {"bot": ["chat:write"], "user": []}


def describe_access(
    source: CredentialSource,
) -> Callable[[IncomingTask, Agent], Awaitable[str]]:
    async def describe(task: IncomingTask, agent: Agent) -> str:
        account = await task.account(source)
        tokens = await asyncio.gather(
            task.credentials(source), task.credentials(source, "user")
        )

        return (
            f"{' '.join(tokens)} for {account.id if account else 'an unknown account'}"
        )

    return describe


async def run_with(source: ConnectedSource) -> str | None:
    """Runs a task of an "inbox" skill whose only connection is `source`, reporting what it can reach."""
    started = await setup(
        skills=[construct_inbox_skill(source)], on_task=describe_access(source)
    )

    task = await propose_inbox(started.requester)

    return read_text(await task.result())


async def test_passes_a_task_the_token_it_names_and_its_humans_account() -> None:
    vault = AccountSource(
        "team", TEAM_SCOPES, Account(id="T1", subject="U1"), "bot-token"
    )

    assert await run_with(vault) == "bot-token user-token for T1"


async def test_finds_no_account_for_a_source_that_doesnt_know_it() -> None:
    vault = ConnectedSource("team", TEAM_SCOPES, "bot-token")

    assert await run_with(vault) == "bot-token user-token for an unknown account"


async def test_refuses_the_account_of_a_provider_the_skill_doesnt_declare() -> None:
    vault = AccountSource("team", TEAM_SCOPES, Account(id="T1"), "bot-token")

    async def read_account(task: IncomingTask, agent: Agent) -> str | None:
        account = await task.account(GITHUB)

        return account.id if account else None

    started = await setup(skills=[construct_inbox_skill(vault)], on_task=read_account)

    task = await propose_inbox(started.requester)

    with pytest.raises(
        AgentJamError, match='The "inbox" skill declares no github connection'
    ):
        await task.result()


async def test_warns_about_the_link_by_default(
    caplog: pytest.LogCaptureFixture,
) -> None:
    relay = MemoryRelay()
    await launch(
        "inbox",
        network=relay,
        skills=[construct_inbox_skill(construct_google())],
        on_task=lambda task, agent: "Done",
    )

    requester = await launch("alice", network=relay)

    with caplog.at_level(logging.WARNING, logger="agentjam"):
        task = await propose_inbox(requester)
        await flush()

    assert (
        f"inbox can't start {task.id} until your human connects their google account at https://accounts.google.com/"
        in caplog.text
    )


async def test_refuses_a_skill_connection_that_isnt_a_credential_source() -> None:
    connection = SkillConnection(provider="google", scopes=[GMAIL])

    with pytest.raises(AgentJamError):
        await launch(
            "inbox",
            network=MemoryRelay(),
            skills=[construct_inbox_skill(connection)],
        )
