import asyncio
from collections.abc import Iterator
from dataclasses import dataclass

import httpx
import pytest
import respx

from agentjam import (
    ActionRequest,
    Agent,
    AgentJamError,
    IncomingTask,
    MemoryRelay,
    OAuthConnection,
    OutgoingTask,
    Skill,
    connect,
)
from agentjam._connections import ConnectionEvent, ConnectionGrant, ConnectionRevoked
from agentjam._protocol import ConnectedAccount
from agentjam._types import Account, ConnectionHolder
from agentjam.google import google_connection
from tests.credentials import read_text
from tests.helpers import construct_id_token, launch, wait_until

GMAIL = "https://www.googleapis.com/auth/gmail.readonly"

REVOKE_URL = "https://oauth2.googleapis.com/revoke"

ACCOUNT = Account(id="1234", name="ada@example.com")


def construct_google() -> OAuthConnection:
    return google_connection(
        scopes=[GMAIL],
        client_id="client-id",
        client_secret="client-secret",
        redirect_uri="https://executor.example/oauth/callback",
    )


def approve(request: ActionRequest) -> str:
    """Returns the callback URL Google redirects the human to after they open the request's link."""
    state = httpx.URL(request.actions[0].url).params["state"]

    return f"/oauth/callback?code=code-1&state={state}"


def answer_google(request: httpx.Request) -> httpx.Response:
    if str(request.url) == REVOKE_URL:
        return httpx.Response(200)

    id_token = construct_id_token({"sub": "1234", "email": "ada@example.com"})

    return httpx.Response(
        200, json={"access_token": "access-1", "expires_in": 3600, "id_token": id_token}
    )


def watch_events(connection: OAuthConnection) -> list[ConnectionEvent]:
    events: list[ConnectionEvent] = []
    connection.watch(events.append)

    return events


async def connect_inbox(relay: MemoryRelay, google: OAuthConnection) -> Agent:
    skill = Skill(name="inbox", description="", connections=[google])

    return await connect("inbox", network=relay, skills=[skill])


@dataclass
class Setup:
    google: OAuthConnection
    inbox: Agent
    requester: Agent
    requests: list[ActionRequest]
    started: list[IncomingTask]


@pytest.fixture(autouse=True)
def google_endpoints() -> Iterator[None]:
    with respx.mock(assert_all_called=False) as router:
        router.route().mock(side_effect=answer_google)
        yield


@pytest.fixture
def relay() -> MemoryRelay:
    return MemoryRelay(humans={"alice": "ada@example.com"})


@pytest.fixture
def release() -> Iterator[asyncio.Event]:
    released = asyncio.Event()

    yield released

    released.set()


async def setup(
    relay: MemoryRelay,
    google: OAuthConnection | None = None,
    holding: asyncio.Event | None = None,
) -> Setup:
    """Connects an "inbox" whose skill needs `google` and holds each task until `holding` is set, and an "alice" whose
    human consents at every link she hears of."""
    connection = google or construct_google()
    requests: list[ActionRequest] = []
    started: list[IncomingTask] = []

    async def reply(task: IncomingTask, agent: Agent) -> str:
        token = await task.credentials(connection)
        started.append(task)
        if holding is not None:
            await holding.wait()

        return f"Token {token}"

    async def consent(request: ActionRequest, agent: Agent) -> None:
        requests.append(request)
        await connection.callback(approve(request))

    skill = Skill(
        name="inbox", description="Summarizes your inbox", connections=[connection]
    )
    inbox = await launch("inbox", network=relay, skills=[skill], on_task=reply)
    requester = await launch("alice", network=relay, on_action_required=consent)

    return Setup(connection, inbox, requester, requests, started)


async def start_held_task(started: Setup) -> OutgoingTask:
    task = await started.requester.propose("inbox", "Summarize", skill="inbox")
    await wait_until(lambda: len(started.started) == 1)

    return task


def construct_holder(task: OutgoingTask) -> ConnectionHolder:
    return ConnectionHolder(requester="alice", id=task.id)


async def test_holds_a_task_until_its_human_connects_then_keeps_the_grant_for_the_humans_next_task(
    relay: MemoryRelay,
) -> None:
    started = await setup(relay)

    first = await started.requester.propose("inbox", "Summarize", skill="inbox")
    first_text = read_text(await first.result())
    second = await started.requester.propose("inbox", "Summarize", skill="inbox")

    assert first_text == "Token access-1"
    assert read_text(await second.result()) == "Token access-1"
    assert len(started.requests) == 1


async def test_files_each_grant_under_the_human_behind_the_tasks_chain(
    relay: MemoryRelay, release: asyncio.Event
) -> None:
    started = await setup(relay, holding=release)

    holder = construct_holder(await start_held_task(started))

    assert await started.inbox.grants(started.google) == [
        ConnectionGrant(requester="alice", id=holder.id, principal="ada@example.com")
    ]
    assert await started.inbox.account(started.google, holder) == ACCOUNT
    assert relay.accounts_of("alice", holder.id) == [
        ConnectedAccount(provider="google", id="1234", name="ada@example.com")
    ]


async def test_shares_an_agents_grants_between_its_sessions(
    relay: MemoryRelay, release: asyncio.Event
) -> None:
    started = await setup(relay, holding=release)
    holder = construct_holder(await start_held_task(started))
    google = construct_google()

    await connect_inbox(relay, google)

    assert await google.token(holder) == "access-1"


async def test_tells_every_live_session_of_the_executor_once_one_revokes_a_grant_its_work_holds(
    relay: MemoryRelay, release: asyncio.Event
) -> None:
    started = await setup(relay, holding=release)
    task = await start_held_task(started)
    second = construct_google()
    await connect_inbox(relay, second)
    events = [watch_events(started.google), watch_events(second)]

    await started.google.revoke("ada@example.com")
    await wait_until(lambda: len(events[1]) == 1)

    assert events == [
        [
            ConnectionRevoked(
                provider="google",
                principal="ada@example.com",
                requesters=["alice"],
                holders=[construct_holder(task)],
                reason="The executor removed the connection",
                account=ACCOUNT,
            )
        ],
        [
            ConnectionRevoked(
                provider="google",
                principal="ada@example.com",
                requesters=["alice"],
                holders=[construct_holder(task)],
                reason="inbox revoked its google access",
            )
        ],
    ]
    with pytest.raises(AgentJamError, match="removed the connection"):
        await task.result()


async def test_keeps_each_executors_grants_from_the_others(
    relay: MemoryRelay, release: asyncio.Event
) -> None:
    started = await setup(relay, holding=release)
    holder = construct_holder(await start_held_task(started))
    google = construct_google()
    skill = Skill(name="inbox", description="", connections=[google])
    await launch("scout", network=relay, skills=[skill])
    grant = ConnectionGrant(
        requester="alice", id=holder.id, principal="ada@example.com"
    )

    with pytest.raises(
        AgentJamError, match=f"scout executes no task or schedule {holder.id} for alice"
    ):
        await google.authorize(grant)
