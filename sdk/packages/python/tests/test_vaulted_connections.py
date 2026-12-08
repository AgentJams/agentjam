import asyncio
import contextlib
import math
import time
from collections.abc import Awaitable, Callable, Iterator
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any, Unpack

import httpx
import pytest
import respx
import time_machine

from agentjam import (
    AccessRequiredError,
    AccountRevocation,
    ActionRequest,
    Agent,
    AgentJamError,
    AlreadyConnectedError,
    ConnectionFailedError,
    ConnectionRevokedError,
    ConnectOptions,
    Cron,
    IncomingTask,
    OAuthConnection,
    Skill,
    TaskCanceledError,
    TaskCommittedError,
    connect,
)
from agentjam._connections import (
    ConnectionEvent,
    ConnectionGrant,
    ConnectionHolder,
    ConnectionRevoked,
)
from agentjam._protocol import (
    ConnectionReadyEnvelope,
    ConnectionRequiredEnvelope,
    ConnectionRevokedEnvelope,
)
from agentjam._relay.grant_book import RevocationNotice
from agentjam._types import Account
from agentjam.github import github_connection
from agentjam.google import google_connection
from tests.credentials import await_first_run, read_text
from tests.gateway import FakeGateway
from tests.helpers import (
    ManualRelay,
    construct_id_token,
    flush,
    launch,
    launched,
    start_first_runs_right_away,
    wait_until,
)
from tests.oauth_vault import FakeOAuthVault, Grant, VaultRequest
from tests.scripted_relay import RelinkRequest, ScriptedRelay, TaskParties
from tests.transport import FakeTransport

GMAIL = "https://www.googleapis.com/auth/gmail.readonly"

CALENDAR = "https://www.googleapis.com/auth/calendar.readonly"

TOKEN_URL = "https://oauth2.googleapis.com/token"

REVOKE_URL = "https://oauth2.googleapis.com/revoke"

USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo"

ACCOUNT = {"id": "1234", "name": "ada@example.com"}

HELD = ConnectionHolder(requester="alice", id="schedule-1")

HELD_BODY = {"requester": "alice", "id": "schedule-1"}

HEARING_TIMEOUT = 1

LOST_REASON = "The human revoked access, or the grant expired"

LINK_LIFETIME = timedelta(hours=1)

RELINK = RelinkRequest(
    requester="alice",
    schedule_id="schedule-1",
    principal="guest:alice",
    provider="google",
)

Handler = Callable[[IncomingTask, Agent], Awaitable[Any]]


def construct_google(
    scopes: list[str] | None = None, *, revoke_on_end: bool = False
) -> OAuthConnection:
    return google_connection(
        scopes=scopes or [GMAIL],
        client_id="client-id",
        client_secret="client-secret",
        redirect_uri="https://executor.example/oauth/callback",
        revoke_on_end=revoke_on_end,
    )


def read_state(request: ActionRequest) -> str:
    assert request.actions, "Expected an action"

    return httpx.URL(request.actions[0].url).params["state"]


def approve(request: ActionRequest, query: str = "code=code-1") -> str:
    """Returns the callback URL Google redirects the human to after they open the request's link."""
    return f"/oauth/callback?{query}&state={read_state(request)}"


def watch_events(connection: OAuthConnection) -> list[ConnectionEvent]:
    events: list[ConnectionEvent] = []
    connection.watch(events.append)

    return events


def compute_past() -> int:
    return int(time.time() * 1000) - 1


def list_revocations(relay: ScriptedRelay) -> list[ConnectionRevokedEnvelope]:
    """Returns the revoked envelopes agents sent to requesters."""
    return [sent for sent in relay.sent if isinstance(sent, ConnectionRevokedEnvelope)]


def list_requirements(relay: ScriptedRelay) -> list[ConnectionRequiredEnvelope]:
    return [sent for sent in relay.sent if isinstance(sent, ConnectionRequiredEnvelope)]


class FakeGoogle:
    """Google's token and revocation endpoints, answering token requests with `answer`, which tests swap."""

    def __init__(self) -> None:
        self.requests: list[httpx.Request] = []
        self.answer = httpx.Response(
            200, json={"access_token": "access-1", "expires_in": 3600}
        )
        self.revocation_refusals = 0
        """Refuses this many revocations before honoring the rest."""
        self.intercept: Callable[[], Awaitable[httpx.Response]] | None = None
        """Answers the next token request instead of `answer`."""

    def respond(self, body: dict[str, Any], status: int = 200) -> None:
        self.answer = httpx.Response(status, json=body)

    def handle(
        self, request: httpx.Request
    ) -> httpx.Response | Awaitable[httpx.Response]:
        self.requests.append(request)
        if str(request.url) == TOKEN_URL and self.intercept is not None:
            intercept, self.intercept = self.intercept, None
            return intercept()

        if str(request.url) == REVOKE_URL and self.revocation_refusals > 0:
            self.revocation_refusals -= 1
            return httpx.Response(503)

        if str(request.url) == REVOKE_URL:
            return httpx.Response(200)

        if str(request.url) == USERINFO_URL:
            return httpx.Response(200, json={"sub": "1234", "email": "ada@example.com"})

        return self.answer

    def list_token_forms(self) -> list[httpx.QueryParams]:
        return [
            httpx.QueryParams(request.content.decode())
            for request in self.requests
            if str(request.url) == TOKEN_URL
        ]

    def count_revocations(self) -> int:
        return sum(str(request.url) == REVOKE_URL for request in self.requests)


@dataclass
class World:
    gateway: FakeGateway
    google: FakeGoogle
    relay: ScriptedRelay

    @property
    def vault(self) -> FakeOAuthVault:
        return self.gateway.vault


@dataclass
class Setup:
    google: OAuthConnection
    inbox: Agent
    requester: Agent
    requests: list[ActionRequest]
    heard: asyncio.Queue[ActionRequest]

    async def next(self) -> ActionRequest:
        """Returns the next action request alice's human hears, in the order they arrive."""
        async with asyncio.timeout(HEARING_TIMEOUT):
            return await self.heard.get()


@pytest.fixture
def clock() -> Iterator[time_machine.Traveller]:
    with time_machine.travel(datetime.now(UTC), tick=True) as traveller:
        yield traveller


@pytest.fixture
def world() -> Iterator[World]:
    start_first_runs_right_away()

    with respx.mock(assert_all_called=False) as router:
        gateway = FakeGateway(router, FakeTransport({}))
        google = FakeGoogle()
        router.route().mock(side_effect=google.handle)
        relay = ScriptedRelay()
        relay.grant_vault = gateway
        gateway.vault.on_revoked = relay.notice_revocation
        yield World(gateway, google, relay)


async def setup(
    world: World,
    google: OAuthConnection | None = None,
    **executor: Unpack[ConnectOptions],
) -> Setup:
    """Connects an "inbox" executor whose skill needs `google`, and an "alice" that hears what her human must do."""
    connection = google or construct_google()

    async def reply(task: IncomingTask, agent: Agent) -> str:
        return f"Token {await task.credentials(connection)}"

    skill = Skill(
        name="inbox", description="Summarizes your inbox", connections=[connection]
    )
    options = ConnectOptions(skills=[skill], on_task=reply)
    inbox = await launch("inbox", network=world.relay, **(options | executor))

    requests: list[ActionRequest] = []
    heard: asyncio.Queue[ActionRequest] = asyncio.Queue()

    def hear(request: ActionRequest, agent: Agent) -> None:
        requests.append(request)
        heard.put_nowait(request)

    requester = await launch("alice", network=world.relay, on_action_required=hear)

    return Setup(connection, inbox, requester, requests, heard)


async def propose_inbox(requester: Agent) -> Any:
    return await requester.propose("inbox", "Summarize", skill="inbox")


async def store_expired(
    vault: FakeOAuthVault,
    refresh_token: str | None = None,
    holders: list[dict[str, str]] | None = None,
) -> None:
    tokens: dict[str, Any] = {"accessToken": "access-0", "expiresAt": compute_past()}
    if refresh_token is not None:
        tokens["refreshToken"] = refresh_token

    await vault.store_grant(
        "google",
        "alice",
        Grant(
            tokens={"default": tokens},
            scopes={"default": [GMAIL]},
            holders=[HELD_BODY] if holders is None else holders,
        ),
    )


def lose_next_refresh(google: FakeGoogle) -> None:
    async def refuse() -> httpx.Response:
        return httpx.Response(400, json={"error": "invalid_grant"})

    google.intercept = refuse


def construct_watcher() -> tuple[asyncio.Future[Exception | None], Handler]:
    """Returns a handler that runs until canceled, and the future its cancellation resolves."""
    canceled: asyncio.Future[Exception | None] = (
        asyncio.get_running_loop().create_future()
    )

    async def perform(task: IncomingTask, agent: Agent) -> None:
        try:
            await asyncio.get_running_loop().create_future()
        except asyncio.CancelledError:
            canceled.set_result(task.cancellation)
            raise

    return canceled, perform


class TestAuthorizing:
    async def test_holds_a_task_until_the_human_connects_at_a_link_the_vault_keeps(
        self, world: World
    ) -> None:
        started = await setup(world)

        task = await propose_inbox(started.requester)
        request = await started.next()
        grant = await started.google.callback(approve(request))

        assert read_text(await task.result()) == "Token access-1"
        assert grant == ConnectionGrant(
            requester="alice", id=task.id, principal="guest:alice"
        )

        accounts, authorize, link, consume, settle = world.vault.received[:5]
        assert (accounts.path, accounts.agent, accounts.body) == (
            "/credentials/oauth/accounts",
            "inbox",
            {"requester": "alice", "id": task.id, "provider": "google"},
        )
        assert (authorize.path, authorize.agent, authorize.body) == (
            "/credentials/oauth/authorize",
            "inbox",
            {
                "requester": "alice",
                "id": task.id,
                "provider": "google",
                "requested": {"default": [GMAIL]},
                "impliedScopes": {},
            },
        )
        assert link.path == "/credentials/oauth/authorizations"
        assert link.body == {
            "provider": "google",
            "state": read_state(request),
            "verifier": link.body["verifier"],
            "scopes": {"default": [GMAIL]},
            "url": link.body["url"],
            "impliedScopes": {},
            "holder": {
                "requester": "alice",
                "id": task.id,
                "requested": {"default": [GMAIL]},
            },
        }
        assert isinstance(link.body["verifier"], str)
        assert consume.path == "/credentials/oauth/authorizations/consume"
        assert consume.body == {"provider": "google", "state": read_state(request)}
        assert settle.path == "/credentials/oauth/grants"
        assert settle.body["tokens"]["default"]["accessToken"] == "access-1"
        assert isinstance(settle.body["tokens"]["default"]["expiresAt"], int)
        assert (
            settle.body["scopes"],
            settle.body["account"],
            settle.body["revokeOnEnd"],
        ) == ({"default": [GMAIL]}, ACCOUNT, False)
        assert (
            world.google.list_token_forms()[0]["code_verifier"]
            == (link.body["verifier"])
        )
        assert "/proxy/oauth/token" in world.vault.paths

    async def test_skips_the_link_once_the_vaults_grant_covers_the_skill(
        self, world: World
    ) -> None:
        await world.vault.store_grant(
            "google", "alice", Grant(scopes={"default": [GMAIL]})
        )
        started = await setup(world)

        task = await propose_inbox(started.requester)

        assert read_text(await task.result()) == "Token access-1"
        assert started.requests == []
        assert world.vault.paths[:3] == [
            "/credentials/oauth/accounts",
            "/credentials/oauth/authorize",
            "/proxy/oauth/token",
        ]

    async def test_shares_the_vaults_pending_link_between_proposals_on_one_human(
        self, world: World
    ) -> None:
        started = await setup(world)

        first = await propose_inbox(started.requester)
        second = await propose_inbox(started.requester)
        request = await started.next()

        assert read_state(await started.next()) == read_state(request)

        await started.google.callback(approve(request))

        assert read_text(await first.result()) == "Token access-1"
        assert read_text(await second.result()) == "Token access-1"

    async def test_rejects_every_proposal_on_the_link_once_the_human_denies_access(
        self, world: World
    ) -> None:
        started = await setup(world)
        task = await propose_inbox(started.requester)
        request = await started.next()

        with pytest.raises(AgentJamError, match=r"denied access \(access_denied\)"):
            await started.google.callback(approve(request, "error=access_denied"))

        with pytest.raises(AgentJamError, match=r"denied access \(access_denied\)"):
            await task.result()

        denial = next(
            each
            for each in world.vault.received
            if each.path == "/credentials/oauth/authorizations/deny"
        )
        assert denial.body == {"provider": "google", "state": read_state(request)}

    async def test_keeps_waiting_when_the_human_denies_a_link_a_wider_one_replaced(
        self, world: World
    ) -> None:
        started = await setup(world)
        task = await propose_inbox(started.requester)
        request = await started.next()
        wider = construct_google([GMAIL, CALENDAR])
        skill = Skill(name="inbox", description="", connections=[wider])
        launched.append(await connect("inbox", network=world.relay, skills=[skill]))
        url = await wider.construct_access_url(
            ConnectionGrant(requester="alice", id="schedule-1", principal="guest:alice")
        )

        with pytest.raises(AgentJamError, match="denied access"):
            await started.google.callback(approve(request, "error=access_denied"))

        state = httpx.URL(url).params["state"]
        await started.google.callback(f"/oauth/callback?code=code-1&state={state}")

        assert read_text(await task.result()) == "Token access-1"

    async def test_answers_a_denial_whose_state_the_vault_doesnt_know_with_a_400(
        self, world: World
    ) -> None:
        started = await setup(world)

        answer = await started.inbox.receive_oauth(
            "https://executor.example/oauth/callback?error=access_denied&state=google.unknown"
        )

        assert answer.status == 400

    async def test_mints_again_for_the_scopes_the_vault_asks_for_after_losing_a_race(
        self, world: World
    ) -> None:
        world.vault.racing.append({"default": [GMAIL, CALENDAR]})
        started = await setup(world)

        await propose_inbox(started.requester)
        request = await started.next()

        links = [
            each
            for each in world.vault.received
            if each.path == "/credentials/oauth/authorizations"
        ]
        assert [link.body["scopes"] for link in links] == [
            {"default": [GMAIL]},
            {"default": [GMAIL, CALENDAR]},
        ]
        assert links[1].body["state"] == read_state(request)
        assert links[1].body["holder"] == links[0].body["holder"]

    async def test_stores_the_google_account_an_id_token_names(
        self, world: World
    ) -> None:
        identity = construct_id_token({"sub": "5678", "email": "grace@example.com"})
        started = await setup(world)
        await propose_inbox(started.requester)
        world.google.respond({"access_token": "access-1", "id_token": identity})

        await started.google.callback(approve(await started.next()))

        assert await world.vault.list_accounts("google", "alice") == [
            {
                "account": {"id": "5678", "name": "grace@example.com"},
                "scopes": {"default": [GMAIL]},
            }
        ]

    async def test_hands_the_link_back_for_the_human_to_retry_at_once_the_code_exchange_fails(
        self, world: World
    ) -> None:
        started = await setup(world)
        task = await propose_inbox(started.requester)
        request = await started.next()
        world.google.respond({"error": "server_error"}, 500)

        with pytest.raises(ConnectionFailedError) as failure:
            await started.google.callback(approve(request))

        world.google.respond({"access_token": "access-1", "expires_in": 3600})
        await started.google.callback(approve(request))

        assert failure.value.url == request.actions[0].url
        assert (
            VaultRequest(
                "/credentials/oauth/authorizations/abandoned",
                "inbox",
                {"provider": "google", "state": read_state(request)},
            )
            in world.vault.received
        )
        assert read_text(await task.result()) == "Token access-1"

    async def test_lets_one_callback_at_a_time_take_a_link_the_next_waiting_for_its_code_exchange(
        self, world: World
    ) -> None:
        started = await setup(world)
        await propose_inbox(started.requester)
        request = await started.next()
        exchange: asyncio.Future[httpx.Response] = (
            asyncio.get_running_loop().create_future()
        )
        world.google.intercept = lambda: exchange

        first = asyncio.create_task(started.google.callback(approve(request)))
        await wait_until(lambda: world.google.intercept is None)
        second = asyncio.create_task(started.google.callback(approve(request)))
        exchange.set_result(httpx.Response(200, json={"access_token": "access-1"}))

        await first
        with pytest.raises(AlreadyConnectedError):
            await second

        assert len(world.google.list_token_forms()) == 1

    async def test_answers_a_second_callback_at_a_link_the_vault_settled_with_a_page_saying_the_account_is_already_connected(
        self, world: World
    ) -> None:
        started = await setup(world)
        await propose_inbox(started.requester)
        request = await started.next()
        await started.google.callback(approve(request))

        answer = await started.inbox.receive_oauth(approve(request))

        assert answer.status == 200
        assert (
            "Your Google account is already connected, so you can close this tab."
            in (answer.body or "")
        )
        with pytest.raises(
            AlreadyConnectedError, match=r"^The google account is already connected$"
        ):
            await started.google.callback(approve(request))
        assert len(world.google.list_token_forms()) == 1

    async def test_offers_no_retry_once_the_link_expired_during_the_code_exchange(
        self, world: World, clock: time_machine.Traveller
    ) -> None:
        started = await setup(world)
        await propose_inbox(started.requester)
        request = await started.next()

        async def expire() -> httpx.Response:
            clock.shift(LINK_LIFETIME)

            return httpx.Response(500, json={"error": "server_error"})

        world.google.intercept = expire

        with pytest.raises(AgentJamError) as failure:
            await started.google.callback(approve(request))

        assert not isinstance(failure.value, ConnectionFailedError)
        assert (
            str(failure.value) == "The provider refused the token request: server_error"
        )

    async def test_retries_storing_the_tokens_with_the_same_state_without_handing_the_link_back(
        self, world: World
    ) -> None:
        started = await setup(world)
        task = await propose_inbox(started.requester)
        request = await started.next()
        world.vault.unreachable = 1

        await started.google.callback(approve(request))

        settles = [
            each.body["state"]
            for each in world.vault.received
            if each.path == "/credentials/oauth/grants"
        ]
        assert settles == [read_state(request), read_state(request)]
        assert "/credentials/oauth/authorizations/abandoned" not in world.vault.paths
        assert read_text(await task.result()) == "Token access-1"

    async def test_keeps_the_link_settled_once_storing_the_tokens_keeps_failing(
        self, world: World
    ) -> None:
        started = await setup(world)
        await propose_inbox(started.requester)
        request = await started.next()
        world.vault.unreachable = 3

        with pytest.raises(AgentJamError) as failure:
            await started.google.callback(approve(request))

        assert not isinstance(failure.value, ConnectionFailedError)
        assert "The vault is unreachable" in str(failure.value)
        assert "/credentials/oauth/authorizations/abandoned" not in world.vault.paths

    async def test_asks_again_after_a_partial_consent_discarding_tokens_that_connected_nothing(
        self, world: World
    ) -> None:
        started = await setup(
            world, construct_google([GMAIL, CALENDAR], revoke_on_end=True)
        )
        task = await propose_inbox(started.requester)
        request = await started.next()
        world.google.respond({"access_token": "access-1", "scope": GMAIL})

        with pytest.raises(AgentJamError, match="didn't grant every scope"):
            await started.google.callback(approve(request))

        retry = await started.next()
        relink = world.vault.received[-1]
        assert read_state(retry) != read_state(request)
        assert world.google.count_revocations() == 1
        assert relink.path == "/credentials/oauth/authorizations"
        assert (
            relink.body["state"],
            relink.body["scopes"],
            relink.body["replaces"],
        ) == (read_state(retry), {"default": [GMAIL, CALENDAR]}, read_state(request))

        world.google.respond(
            {"access_token": "access-2", "scope": f"{GMAIL} {CALENDAR}"}
        )
        await started.google.callback(approve(retry))

        assert read_text(await task.result()) == "Token access-2"

        await wait_until(lambda: world.google.count_revocations() == 2)

    async def test_refuses_an_authorization_the_vault_let_expire(
        self, world: World, clock: time_machine.Traveller
    ) -> None:
        started = await setup(world)
        await propose_inbox(started.requester)
        request = await started.next()
        clock.shift(LINK_LIFETIME)

        with pytest.raises(AgentJamError, match="The authorization expired"):
            await started.google.callback(approve(request))

    async def test_answers_a_callback_whose_state_the_vault_doesnt_know_with_a_400(
        self, world: World
    ) -> None:
        started = await setup(world)

        answer = await started.inbox.receive_oauth(
            "https://executor.example/oauth/callback?code=c&state=google.unknown"
        )

        assert answer.status == 400

    async def test_mints_a_fresh_link_for_a_task_that_lacks_access_the_grant_covers(
        self, world: World
    ) -> None:
        await world.vault.store_grant(
            "google", "alice", Grant(scopes={"default": [GMAIL]})
        )
        started = await setup(world)

        url = await started.google.construct_access_url(
            ConnectionGrant(requester="alice", id="schedule-1", principal="guest:alice")
        )

        link = world.vault.received[-1]
        assert httpx.URL(url).params["state"].startswith("google.")
        assert link.path == "/credentials/oauth/authorizations"
        assert link.body["holder"] == {**HELD_BODY, "requested": {"default": [GMAIL]}}


class TestTokens:
    async def test_refreshes_an_expired_token_under_the_vaults_lease(
        self, world: World
    ) -> None:
        await store_expired(world.vault, "refresh-1")
        started = await setup(world)

        assert await started.inbox.credentials(started.google, HELD) == "access-1"

        refreshed = world.vault.received[-1]
        assert world.google.list_token_forms()[0]["refresh_token"] == "refresh-1"
        assert refreshed.path == "/credentials/oauth/grants/refreshed"
        assert (refreshed.body["provider"], refreshed.body["version"]) == ("google", 1)
        assert await started.inbox.credentials(started.google, HELD) == "access-1"
        assert len(world.google.list_token_forms()) == 1

    async def test_waits_while_another_instance_holds_the_lease(
        self, world: World
    ) -> None:
        await world.vault.store_grant("google", "alice", Grant(holders=[HELD_BODY]))
        world.vault.busy.append(10)
        started = await setup(world)

        assert await started.inbox.credentials(started.google, HELD) == "access-1"

        assert world.vault.paths == ["/proxy/oauth/token", "/proxy/oauth/token"]
        assert world.google.list_token_forms() == []

    async def test_gives_up_once_another_instance_holds_the_lease_too_long(
        self, world: World
    ) -> None:
        await world.vault.store_grant("google", "alice", Grant(holders=[HELD_BODY]))
        world.vault.busy.append(60_000)
        started = await setup(world)

        with pytest.raises(
            AgentJamError, match="Another instance is still refreshing the google token"
        ):
            await started.inbox.credentials(started.google, HELD)

    async def test_reads_the_token_again_once_another_instance_stored_its_refresh_first(
        self, world: World
    ) -> None:
        await store_expired(world.vault, "refresh-1")
        world.vault.stale_tokens = {"accessToken": "access-elsewhere"}
        started = await setup(world)

        assert (
            await started.inbox.credentials(started.google, HELD) == "access-elsewhere"
        )

        assert len(world.google.list_token_forms()) == 1

    async def test_abandons_the_lease_when_a_refresh_fails_for_a_passing_reason(
        self, world: World, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr("agentjam._connections.compute_backoff", lambda *_: 0)
        await store_expired(world.vault, "refresh-1")
        world.google.respond({"error": "temporarily_unavailable"}, 503)
        started = await setup(world)

        with pytest.raises(AgentJamError, match="temporarily_unavailable"):
            await started.inbox.credentials(started.google, HELD)

        abandoned = world.vault.received[-1]
        assert (abandoned.path, abandoned.body) == (
            "/credentials/oauth/grants/abandoned",
            {**HELD_BODY, "provider": "google", "version": 1},
        )

        world.google.respond({"access_token": "access-1", "expires_in": 3600})

        assert await started.inbox.credentials(started.google, HELD) == "access-1"

    async def test_loses_a_grant_whose_expired_token_has_no_refresh_token(
        self, world: World
    ) -> None:
        await store_expired(world.vault)
        started = await setup(world)

        with pytest.raises(AccessRequiredError, match="no refresh token"):
            await started.inbox.credentials(started.google, HELD)

        assert "/credentials/oauth/grants/lost" in world.vault.paths
        assert world.google.list_token_forms() == []

    async def test_raises_connection_revoked_for_a_task_the_vault_holds_no_grant_for(
        self, world: World
    ) -> None:
        started = await setup(world)

        with pytest.raises(ConnectionRevokedError):
            await started.inbox.credentials(started.google, HELD)

    async def test_reads_the_account_the_vaults_grant_connects(
        self, world: World
    ) -> None:
        await world.vault.store_grant(
            "google",
            "alice",
            Grant(scopes={"default": [GMAIL]}, account={"id": "ada@example.com"}),
        )
        google = construct_google()

        async def read_account(task: IncomingTask, agent: Agent) -> str | None:
            account = await task.account(google)

            return account.id if account is not None else None

        started = await setup(world, google, on_task=read_account)

        task = await propose_inbox(started.requester)

        assert read_text(await task.result()) == "ada@example.com"
        assert "/credentials/oauth/grants/account" in world.vault.paths


class TestLosing:
    async def test_asks_the_human_to_connect_again_for_each_holder_ending_none_of_their_work(
        self, world: World
    ) -> None:
        await store_expired(world.vault, "refresh-1")
        world.google.respond({"error": "invalid_grant"}, 400)
        started = await setup(world)
        events = watch_events(started.google)

        with pytest.raises(AccessRequiredError, match="revoked access"):
            await started.inbox.credentials(started.google, HELD)

        assert (
            VaultRequest(
                "/credentials/oauth/grants/lost",
                "inbox",
                {**HELD_BODY, "provider": "google", "reason": LOST_REASON},
            )
            in world.vault.received
        )
        assert [
            (sent.to, sent.proposal_id, sent.provider, sent.reason)
            for sent in list_requirements(world.relay)
        ] == [("alice", HELD.id, "google", LOST_REASON)]
        assert list_revocations(world.relay) == []

        await flush()

        assert events == []

    async def test_ends_the_work_that_cant_wait_on_its_human_such_as_a_committed_task(
        self, world: World
    ) -> None:
        await store_expired(world.vault, "refresh-1")
        world.google.respond({"error": "invalid_grant"}, 400)
        world.relay.refuse_next(
            "connection.required", TaskCommittedError("The task was committed")
        )
        started = await setup(world)
        events = watch_events(started.google)

        with pytest.raises(ConnectionRevokedError, match="revoked access"):
            await started.inbox.credentials(started.google, HELD)

        assert [
            (sent.to, sent.principal, sent.reason, sent.holders)
            for sent in list_revocations(world.relay)
        ] == [("alice", "guest:alice", LOST_REASON, [HELD])]

        await wait_until(lambda: len(events) == 1)

        assert events == [
            ConnectionRevoked(
                provider="google",
                principal="guest:alice",
                requesters=["alice"],
                holders=[HELD],
                reason=LOST_REASON,
            )
        ]

    async def test_raises_access_required_outside_a_task_while_the_work_waits_on_its_human(
        self, world: World
    ) -> None:
        await store_expired(world.vault, "refresh-1")
        world.google.respond({"error": "invalid_grant"}, 400)
        started = await setup(world)
        with contextlib.suppress(AccessRequiredError):
            await started.inbox.credentials(started.google, HELD)

        with pytest.raises(AccessRequiredError):
            await started.inbox.credentials(started.google, HELD)
        with pytest.raises(AccessRequiredError):
            await started.inbox.account(started.google, HELD)

    async def test_holds_a_task_whose_grant_the_provider_lost_until_its_human_connects_again(
        self, world: World
    ) -> None:
        await store_expired(world.vault, "refresh-1", holders=[])
        lose_next_refresh(world.google)
        started = await setup(world)

        task = await propose_inbox(started.requester)
        request = await started.next()
        await started.google.callback(approve(request))

        assert read_text(await task.result()) == "Token access-1"
        assert request.proposal_id == task.id
        assert [(action.provider, action.reason) for action in request.actions] == [
            ("google", LOST_REASON)
        ]
        assert len(started.requests) == 1

    async def test_asks_for_a_scheduled_run_as_well_as_its_schedule_then_goes_on(
        self, world: World
    ) -> None:
        await store_expired(world.vault, "refresh-1", holders=[])
        lose_next_refresh(world.google)
        started = await setup(world)

        schedule = await started.requester.schedule(
            "inbox", "Daily summary", skill="inbox", cron=Cron(expression="0 9 * * *")
        )
        first = await_first_run(schedule)
        schedule_asked = await started.next()
        run_asked = await started.next()
        await started.google.callback(approve(schedule_asked))
        run = await first

        assert read_text(await run.result()) == "Token access-1"
        assert schedule_asked.proposal_id == schedule.id
        assert run_asked.proposal_id == run.id
        assert read_state(run_asked) == read_state(schedule_asked)

    async def test_gives_a_schedule_paused_on_a_lost_grant_a_fresh_link_once_its_human_asks(
        self, world: World
    ) -> None:
        await setup(world)

        world.relay.notice_relink("inbox", RELINK)
        await wait_until(lambda: len(list_requirements(world.relay)) == 1)

        [required] = list_requirements(world.relay)
        assert (required.to, required.proposal_id, required.reason) == (
            "alice",
            HELD.id,
            LOST_REASON,
        )
        assert any(
            request.path == "/credentials/oauth/authorizations"
            and request.body["holder"]
            == {**HELD_BODY, "requested": {"default": [GMAIL]}}
            for request in world.vault.received
        )

    async def test_tells_the_relay_a_schedule_is_ready_once_its_human_connected_before_asking(
        self, world: World
    ) -> None:
        await world.vault.store_grant(
            "google", "alice", Grant(scopes={"default": [GMAIL]})
        )
        await setup(world)

        world.relay.notice_relink("inbox", RELINK)
        await wait_until(
            lambda: any(
                isinstance(sent, ConnectionReadyEnvelope)
                and sent.proposal_id == HELD.id
                for sent in world.relay.sent
            )
        )

        assert list_requirements(world.relay) == []


class TestReleasing:
    async def test_releases_each_ended_task_while_the_vault_keeps_a_grant_without_revoke_on_end(
        self, world: World
    ) -> None:
        started = await setup(world)
        task = await propose_inbox(started.requester)
        await started.google.callback(approve(await started.next()))

        await task.result()
        await wait_until(lambda: world.vault.paths[-1] == "/proxy/oauth/release")

        assert world.vault.received[-1].body == {
            "requester": "alice",
            "id": task.id,
            "provider": "google",
        }
        assert len(await world.vault.list_accounts("google", "alice")) == 1
        assert world.google.count_revocations() == 0

    async def test_revokes_what_the_vault_hands_back_once_a_revoke_on_end_grants_last_task_ends(
        self, world: World
    ) -> None:
        started = await setup(world, construct_google(revoke_on_end=True))
        task = await propose_inbox(started.requester)
        await started.google.callback(approve(await started.next()))

        await task.result()
        await wait_until(lambda: world.google.count_revocations() == 1)

        settle = next(
            each
            for each in world.vault.received
            if each.path == "/credentials/oauth/grants"
        )
        assert settle.body["revokeOnEnd"] is True
        assert await world.vault.list_accounts("google", "alice") == []

    async def test_asks_again_to_release_a_holder_whose_work_the_relay_still_holds_open(
        self, world: World
    ) -> None:
        started = await setup(world, construct_google(revoke_on_end=True))
        task = await propose_inbox(started.requester)
        await started.google.callback(approve(await started.next()))
        world.vault.held = 1

        await task.result()
        await wait_until(lambda: world.google.count_revocations() == 1)

        assert world.vault.paths.count("/proxy/oauth/release") == 2

    async def test_stops_asking_to_release_once_the_executor_disconnects(
        self, world: World
    ) -> None:
        started = await setup(world)
        task = await propose_inbox(started.requester)
        await started.google.callback(approve(await started.next()))
        world.vault.held = math.inf

        await task.result()
        await wait_until(lambda: "/proxy/oauth/release" in world.vault.paths)
        await started.inbox.close()
        await asyncio.sleep(0.4)

        assert world.vault.paths.count("/proxy/oauth/release") == 1

    async def test_leaves_handing_a_tasks_grant_over_to_its_subscription_to_the_network(
        self, world: World
    ) -> None:
        await world.vault.store_grant("google", "alice", Grant(holders=[HELD_BODY]))
        started = await setup(world)
        sent = len(world.vault.received)

        await started.google.hand_over(
            HELD, HELD.model_copy(update={"id": "schedule-1:subscription"})
        )

        assert len(world.vault.received) == sent

    async def test_retries_revoking_with_the_provider_once_the_vault_dropped_the_tokens(
        self, world: World
    ) -> None:
        await world.vault.store_grant("google", "alice", Grant(holders=[HELD_BODY]))
        world.google.revocation_refusals = 1
        started = await setup(world)

        await started.google.revoke("guest:alice")

        assert world.google.count_revocations() == 2


class TestRevoking:
    async def test_revokes_through_the_vault_and_the_provider_telling_each_requester(
        self, world: World
    ) -> None:
        await world.vault.store_grant(
            "google", "alice", Grant(scopes={"default": [GMAIL]})
        )
        canceled, perform = construct_watcher()
        started = await setup(world, on_task=perform)
        events = watch_events(started.google)
        task = await propose_inbox(started.requester)
        await wait_until(lambda: "/credentials/oauth/authorize" in world.vault.paths)

        await started.google.revoke("guest:alice")

        revoke = world.vault.received[-1]
        assert world.google.count_revocations() == 1
        assert revoke.path == "/proxy/oauth/revoke"
        assert revoke.body == {"provider": "google", "principal": "guest:alice"}
        assert [
            (sent.to, sent.principal, sent.reason)
            for sent in list_revocations(world.relay)
        ] == [("alice", "guest:alice", "The executor removed the connection")]

        await flush()

        assert len(events) == 1
        assert isinstance(events[0], ConnectionRevoked)
        assert events[0].principal == "guest:alice"

        world.relay.end_task(
            TaskParties(requester="alice", task_id=task.id, executor="inbox"),
            "connection_revoked",
            "The executor removed the connection",
        )

        reason = await asyncio.wait_for(canceled, HEARING_TIMEOUT)
        assert isinstance(reason, TaskCanceledError)
        assert reason.code == "connection_revoked"

    async def test_leaves_ending_the_work_to_the_relay_when_the_networks_notice_arrives(
        self, world: World
    ) -> None:
        canceled, perform = construct_watcher()
        started = await setup(world, on_task=perform)
        events = watch_events(started.google)
        task = await propose_inbox(started.requester)
        await wait_until(lambda: "/credentials/oauth/authorize" in world.vault.paths)

        world.relay.notice_revocation(
            "inbox",
            RevocationNotice(
                provider="google",
                principal="guest:alice",
                reason="revoked by the user",
                holders=[ConnectionHolder(requester="alice", id=task.id)],
            ),
        )
        await wait_until(lambda: len(events) == 1)
        await flush()

        assert isinstance(events[0], ConnectionRevoked)
        assert events[0].reason == "revoked by the user"
        assert list_revocations(world.relay) == []
        assert not canceled.done()

    async def test_reports_its_own_revocation_once_whichever_of_the_response_and_notice_comes_first(
        self, world: World
    ) -> None:
        await world.vault.store_grant("google", "alice", Grant(holders=[HELD_BODY]))
        started = await setup(world)
        events = watch_events(started.google)
        loop = asyncio.get_running_loop()

        def notice_later(agent: str, notice: RevocationNotice) -> None:
            loop.call_later(0.02, world.relay.notice_revocation, agent, notice)

        world.vault.on_revoked = notice_later

        await started.google.revoke("guest:alice")
        await asyncio.sleep(0.06)

        assert events == [
            ConnectionRevoked(
                provider="google",
                principal="guest:alice",
                requesters=["alice"],
                holders=[HELD],
                reason="The executor removed the connection",
            )
        ]

    async def test_tells_every_live_session_of_the_executor_through_its_own_connection(
        self, world: World
    ) -> None:
        await world.vault.store_grant("google", "alice", Grant(holders=[HELD_BODY]))
        first, second = construct_google(), construct_google()
        await setup(world, first)
        skill = Skill(name="inbox", description="", connections=[second])
        launched.append(await connect("inbox", network=world.relay, skills=[skill]))
        events = [watch_events(first), watch_events(second)]

        await first.revoke("guest:alice")

        await wait_until(lambda: len(events[0]) == 1 and len(events[1]) == 1)
        await flush()

        assert [len(heard) for heard in events] == [1, 1]
        assert len(list_revocations(world.relay)) == 1

    async def test_ends_every_grant_of_an_account_through_the_vault(
        self, world: World
    ) -> None:
        await world.vault.store_grant(
            "google", "alice", Grant(account={"id": "acme"}, holders=[HELD_BODY])
        )
        started = await setup(world)
        events = watch_events(started.google)

        await started.google.revoke_account(
            AccountRevocation(id="acme", reason="Acme left")
        )

        revocation = world.vault.received[-1]
        assert revocation.path == "/credentials/oauth/accounts/revoke"
        assert revocation.body == {
            "provider": "google",
            "id": "acme",
            "reason": "Acme left",
        }
        assert await world.vault.list_accounts("google", "alice") == []
        assert [
            (sent.to, sent.principal, sent.reason)
            for sent in list_revocations(world.relay)
        ] == [("alice", "guest:alice", "Acme left")]

        await wait_until(lambda: len(events) == 1)

        assert isinstance(events[0], ConnectionRevoked)
        assert events[0].reason == "Acme left"
        assert world.google.count_revocations() == 0


class TestOutsideATask:
    async def test_lists_the_grants_the_vault_holds_and_reads_a_token_and_account_for_each(
        self, world: World
    ) -> None:
        account = {"id": "1234", "name": "ada@example.com"}
        await world.vault.store_grant(
            "google", "alice", Grant(holders=[HELD_BODY], account=account)
        )
        started = await setup(world)

        grants = await started.inbox.grants(started.google)

        listing = world.vault.received[-1]
        assert grants == [
            ConnectionGrant(requester="alice", id="schedule-1", principal="guest:alice")
        ]
        assert (listing.path, listing.body) == (
            "/credentials/oauth/holders",
            {"provider": "google"},
        )
        assert await started.inbox.credentials(started.google, grants[0]) == "access-1"
        assert await started.inbox.account(started.google, grants[0]) == Account(
            id="1234", name="ada@example.com"
        )

    async def test_refuses_to_read_the_account_for_work_the_vault_holds_no_grant_for(
        self, world: World
    ) -> None:
        started = await setup(world)

        with pytest.raises(ConnectionRevokedError):
            await started.inbox.account(started.google, HELD)

    async def test_refuses_a_connection_no_skill_declares(self, world: World) -> None:
        started = await setup(world)
        github = github_connection(
            scopes=["repo"],
            client_id="client-id",
            client_secret="client-secret",
            redirect_uri="https://executor.example/oauth/callback",
        )

        with pytest.raises(
            AgentJamError, match="inbox declares no github connection on any skill"
        ):
            await started.inbox.grants(github)


class TestConnecting:
    async def test_refuses_a_relay_that_holds_no_grants(self) -> None:
        skill = Skill(name="inbox", description="", connections=[construct_google()])

        with pytest.raises(AgentJamError, match="holds no OAuth grants"):
            await launch("inbox", network=ManualRelay(), skills=[skill])

    async def test_refuses_one_connection_for_two_agents(self, world: World) -> None:
        started = await setup(world)
        skill = Skill(name="inbox", description="", connections=[started.google])

        with pytest.raises(AgentJamError, match="already serves inbox"):
            await launch("scout", network=world.relay, skills=[skill])

    async def test_cant_reach_the_vault_before_an_agent_connects_it(self) -> None:
        with pytest.raises(AgentJamError, match="connect an agent"):
            await construct_google().token(HELD)
