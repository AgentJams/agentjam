import base64
import json
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import parse_qsl

import httpx
import pytest
import respx
import time_machine

from agentjam._connections import (
    ConnectionEvent,
    ConnectionGrant,
    OAuthConnection,
    oauth_connection,
)
from agentjam._errors import AccessRequiredError, AgentJamError, ConnectionRevokedError
from agentjam._providers import (
    OAuthClient,
    OAuthEndpoints,
    Tokens,
    construct_standard_profile,
    parse_standard_token,
)
from agentjam._types import Account
from agentjam.github import github_app_connection, github_connection, github_profile
from agentjam.google import google_connection, google_profile
from agentjam.slack import slack_connection, slack_profile
from tests.bound_grants import BoundGrants

START = datetime(2026, 3, 2, 9, tzinfo=UTC)

HOUR = timedelta(hours=1)

REDIRECT_URI = "https://executor.example/oauth/callback"

GRANT = ConnectionGrant(requester="planner", id="task-1", principal="alice@example.com")

SECOND = ConnectionGrant(
    requester="planner", id="task-2", principal="alice@example.com"
)

GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token"

GITHUB_REVOKE_URL = "https://api.github.com/applications/client-id/grant"

SLACK_TOKEN_URL = "https://slack.com/api/oauth.v2.access"

SLACK_REVOKE_URL = "https://slack.com/api/auth.revoke"

STANDARD_ENDPOINTS = OAuthEndpoints(
    authorize="https://auth.example/authorize",
    token="https://auth.example/token",
    revoke="https://auth.example/revoke",
)

CLIENT = OAuthClient(client_id="client-id", client_secret="client-secret")


class FakeProvider:
    """Answers every request with `answer`, which tests swap, recording each request."""

    def __init__(self) -> None:
        self.requests: list[httpx.Request] = []
        self.answer: Callable[[httpx.Request], httpx.Response] = lambda _: (
            httpx.Response(204)
        )

    def respond(self, response: Callable[[], httpx.Response]) -> None:
        self.answer = lambda _: response()

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)

        return self.answer(request)


@pytest.fixture(autouse=True)
def clock() -> Iterator[time_machine.Traveller]:
    with time_machine.travel(START, tick=False) as traveller:
        yield traveller


@pytest.fixture
def provider() -> Iterator[FakeProvider]:
    fake = FakeProvider()

    with respx.mock(assert_all_called=False) as router:
        router.route().mock(side_effect=fake.handle)
        yield fake


@dataclass
class Setup:
    connection: OAuthConnection
    grants: BoundGrants
    events: list[ConnectionEvent] = field(default_factory=list)


def setup(build: Callable[..., OAuthConnection], **options: Any) -> Setup:
    """Builds a connection with `build`, such as a platform's preset, recording its events."""
    defaults: dict[str, Any] = {
        "client_id": "client-id",
        "client_secret": "client-secret",
        "redirect_uri": REDIRECT_URI,
    }
    grants = BoundGrants(principal=GRANT.principal)
    started = Setup(grants.bind(build(**(defaults | options))), grants)
    started.connection.watch(started.events.append)

    return started


def read_form(request: httpx.Request) -> dict[str, str]:
    return dict(parse_qsl(request.content.decode()))


async def authorize(connection: OAuthConnection) -> httpx.URL:
    url = await connection.authorize(GRANT)
    assert url is not None, "Expected an authorization URL"

    return httpx.URL(url)


async def connect(connection: OAuthConnection, query: str = "code=code-1") -> httpx.URL:
    url = await authorize(connection)
    await connection.callback(f"/oauth/callback?{query}&state={url.params['state']}")

    return url


def issue_github(**overrides: Any) -> httpx.Response:
    body = {"access_token": "gho_1", "token_type": "bearer", "scope": "repo"}

    return httpx.Response(200, json=body | overrides)


def issue_slack(**overrides: Any) -> httpx.Response:
    body = {
        "ok": True,
        "access_token": "xoxb-1",
        "refresh_token": "xoxe-b1",
        "expires_in": 3600,
        "scope": "chat:write,channels:history",
        "bot_user_id": "UBOT",
        "app_id": "A1",
        "team": {"id": "T1", "name": "Acme"},
        "authed_user": {
            "id": "U1",
            "access_token": "xoxp-1",
            "refresh_token": "xoxe-u1",
            "expires_in": 3600,
            "scope": "search:read",
        },
    }

    return httpx.Response(200, json=body | overrides)


def setup_slack(**options: Any) -> Setup:
    scopes = {"bot": ["chat:write", "channels:history"], "user": ["search:read"]}

    return setup(slack_connection, scopes=scopes, **options)


async def test_asks_google_for_offline_access_with_a_fresh_consent() -> None:
    url = await authorize(setup(google_connection, scopes=["openid"]).connection)

    assert (
        f"{url.scheme}://{url.host}{url.path}"
        == "https://accounts.google.com/o/oauth2/v2/auth"
    )
    assert {
        key: url.params[key]
        for key in ["access_type", "prompt", "include_granted_scopes"]
    } == {
        "access_type": "offline",
        "prompt": "consent",
        "include_granted_scopes": "true",
    }
    assert google_profile.endpoints.revoke == "https://oauth2.googleapis.com/revoke"


async def test_runs_githubs_flow_with_pkce_asking_for_json(
    provider: FakeProvider,
) -> None:
    provider.respond(issue_github)
    started = setup(github_connection, scopes=["repo"])

    url = await connect(started.connection)

    assert (
        f"{url.scheme}://{url.host}{url.path}"
        == "https://github.com/login/oauth/authorize"
    )
    assert url.params["code_challenge_method"] == "S256"
    [request] = provider.requests
    assert str(request.url) == GITHUB_TOKEN_URL
    assert request.headers["accept"] == "application/json"
    assert "code_verifier" in read_form(request)
    assert await started.connection.token(GRANT) == "gho_1"


async def test_counts_the_scopes_a_github_scope_implies_as_granted(
    provider: FakeProvider,
) -> None:
    provider.respond(issue_github)
    started = setup(github_connection, scopes=["repo:status", "public_repo"])

    await connect(started.connection)

    assert started.events[-1].type == "ready"


async def test_connects_the_comma_separated_scopes_github_grants(
    provider: FakeProvider,
) -> None:
    provider.respond(lambda: issue_github(scope="repo,read:org"))
    started = setup(github_connection, scopes=["repo", "read:org"])

    await connect(started.connection)

    assert [event.type for event in started.events] == ["ready"]
    assert await started.connection.token(GRANT) == "gho_1"


async def test_connects_when_github_drops_a_requested_scope_another_granted_scope_implies(
    provider: FakeProvider,
) -> None:
    provider.respond(lambda: issue_github(scope="user"))
    started = setup(github_connection, scopes=["user", "user:email"])

    await connect(started.connection)

    assert await started.connection.authorize(SECOND) is None


async def test_revokes_a_released_github_grant_with_revoke_on_end_and_forgets_it(
    provider: FakeProvider,
) -> None:
    provider.respond(issue_github)
    started = setup(github_connection, scopes=["repo"], revoke_on_end=True)
    await connect(started.connection)
    provider.respond(lambda: httpx.Response(204))

    await started.connection.release(GRANT)

    request = provider.requests[-1]
    assert (request.method, str(request.url)) == ("DELETE", GITHUB_REVOKE_URL)
    assert json.loads(request.content) == {"access_token": "gho_1"}
    assert await started.connection.list_grants() == []


async def test_asks_for_consent_again_when_github_grants_fewer_scopes(
    provider: FakeProvider,
) -> None:
    provider.respond(lambda: issue_github(scope="read:user"))
    started = setup(github_connection, scopes=["repo"])

    with pytest.raises(AgentJamError, match="didn't grant every scope"):
        await connect(started.connection)

    assert [event.type for event in started.events] == ["required"]


async def test_refuses_a_github_code_its_error_answers_despite_a_successful_status(
    provider: FakeProvider,
) -> None:
    provider.respond(
        lambda: httpx.Response(
            200,
            json={
                "error": "bad_verification_code",
                "error_description": "The code passed is incorrect or expired.",
            },
        )
    )
    started = setup(github_connection, scopes=["repo"])

    with pytest.raises(
        AgentJamError, match=r"The code passed is incorrect or expired\."
    ):
        await connect(started.connection)


async def test_asks_the_human_to_connect_github_again_on_a_bad_refresh_token(
    provider: FakeProvider, clock: time_machine.Traveller
) -> None:
    provider.respond(lambda: issue_github(refresh_token="ghr_1", expires_in=28800))
    started = setup(github_connection, scopes=["repo"])
    await connect(started.connection)
    provider.respond(lambda: httpx.Response(200, json={"error": "bad_refresh_token"}))

    clock.shift(timedelta(hours=8))

    with pytest.raises(AccessRequiredError):
        await started.connection.token(GRANT)

    assert len(started.grants.lost) == 1


async def test_revokes_a_github_grant_with_the_clients_basic_credentials(
    provider: FakeProvider,
) -> None:
    provider.respond(issue_github)
    started = setup(github_connection, scopes=["repo"])
    await connect(started.connection)
    provider.respond(lambda: httpx.Response(204))

    await started.connection.revoke(GRANT.principal)

    request = provider.requests[-1]
    credentials = base64.b64encode(b"client-id:client-secret").decode()
    assert (request.method, str(request.url)) == ("DELETE", GITHUB_REVOKE_URL)
    assert request.headers["authorization"] == f"Basic {credentials}"
    assert request.headers["accept"] == "application/vnd.github+json"
    assert json.loads(request.content) == {"access_token": "gho_1"}


async def test_raises_when_github_refuses_a_revocation(provider: FakeProvider) -> None:
    provider.respond(lambda: httpx.Response(422))

    with pytest.raises(
        AgentJamError,
        match=r"The provider refused to revoke the github grant \(status 422\)",
    ):
        await github_profile.revoke_tokens(Tokens(access_token="gho_1"), CLIENT)


async def test_links_a_connected_github_human_to_the_apps_settings_page() -> None:
    started = setup(github_connection, scopes=["repo"])

    assert (
        await started.connection.construct_access_url(GRANT)
        == "https://github.com/settings/connections/applications/client-id"
    )


async def test_connects_github_with_no_scopes(provider: FakeProvider) -> None:
    provider.respond(lambda: issue_github(scope=""))
    started = setup(github_connection, scopes=[])

    url = await connect(started.connection)

    assert url.params["scope"] == ""
    assert await started.connection.token(GRANT) == "gho_1"


async def test_links_a_github_app_to_its_installation_page_without_pkce(
    provider: FakeProvider,
) -> None:
    provider.respond(lambda: issue_github(scope=""))
    started = setup(github_app_connection, slug="acme-bot")

    url = await connect(started.connection)

    assert (
        f"{url.scheme}://{url.host}{url.path}"
        == "https://github.com/apps/acme-bot/installations/new"
    )
    assert "code_challenge" not in url.params
    assert "code_verifier" not in read_form(provider.requests[0])
    assert str(provider.requests[0].url) == GITHUB_TOKEN_URL
    assert (
        await started.connection.construct_access_url(GRANT)
        == "https://github.com/apps/acme-bot/installations/new"
    )


async def test_refreshes_and_revokes_a_github_app_grant_like_githubs(
    provider: FakeProvider, clock: time_machine.Traveller
) -> None:
    provider.respond(
        lambda: issue_github(scope="", refresh_token="ghr_1", expires_in=28800)
    )
    started = setup(github_app_connection, slug="acme-bot")
    await connect(started.connection)
    provider.respond(lambda: issue_github(access_token="ghu_2", scope=""))

    clock.shift(timedelta(hours=8))
    token = await started.connection.token(GRANT)
    provider.respond(lambda: httpx.Response(204))
    await started.connection.revoke(GRANT.principal)

    assert token == "ghu_2"
    assert read_form(provider.requests[1])["refresh_token"] == "ghr_1"
    assert (provider.requests[2].method, str(provider.requests[2].url)) == (
        "DELETE",
        GITHUB_REVOKE_URL,
    )


async def test_asks_slack_for_comma_separated_bot_and_user_scopes_without_pkce() -> (
    None
):
    url = await authorize(setup_slack().connection)

    assert (
        f"{url.scheme}://{url.host}{url.path}" == "https://slack.com/oauth/v2/authorize"
    )
    assert (url.params["scope"], url.params["user_scope"]) == (
        "chat:write,channels:history",
        "search:read",
    )
    assert "code_challenge" not in url.params


async def test_asks_slack_for_only_bot_scopes_when_given_no_user_scopes() -> None:
    url = await authorize(
        setup(slack_connection, scopes={"bot": ["chat:write"]}).connection
    )

    assert url.params["scope"] == "chat:write"
    assert "user_scope" not in url.params


async def test_connects_slacks_bot_and_user_tokens_with_the_workspace_account(
    provider: FakeProvider,
) -> None:
    provider.respond(issue_slack)
    started = setup_slack()

    await connect(started.connection)

    assert str(provider.requests[0].url) == SLACK_TOKEN_URL
    assert "code_verifier" not in read_form(provider.requests[0])
    assert await started.connection.token(GRANT) == "xoxb-1"
    assert await started.connection.token(GRANT, "user") == "xoxp-1"
    assert await started.connection.account(GRANT) == Account(
        id="T1",
        subject="U1",
        name="Acme",
        details={"botUserId": "UBOT", "appId": "A1"},
    )


def test_reads_an_enterprise_installs_account_as_its_enterprise() -> None:
    body = {
        "ok": True,
        "access_token": "xoxb-1",
        "is_enterprise_install": True,
        "team": None,
        "enterprise": {"id": "E1", "name": "Acme Corp"},
        "authed_user": {"id": "U1"},
    }

    parsed = slack_profile.parse_tokens(body, None)

    assert parsed.account == Account(
        id="E1", subject="U1", name="Acme Corp", details={}
    )


def test_reads_a_refreshed_slack_user_token_from_the_top_level() -> None:
    previous = {"user": Tokens(access_token="xoxp-1", refresh_token="xoxe-u1")}
    body = {
        "ok": True,
        "token_type": "user",
        "access_token": "xoxp-2",
        "scope": "search:read",
    }

    parsed = slack_profile.parse_tokens(body, previous)

    assert parsed.tokens == {
        "user": Tokens(access_token="xoxp-2", refresh_token="xoxe-u1")
    }
    assert parsed.scopes == {"user": ["search:read"]}


async def test_refreshes_a_slack_user_token_through_the_connection_keeping_the_bot_token(
    provider: FakeProvider, clock: time_machine.Traveller
) -> None:
    issued = {
        "ok": True,
        "access_token": "xoxb-1",
        "token_type": "bot",
        "scope": "chat:write,channels:history",
        "team": {"id": "T1", "name": "Acme"},
        "enterprise": None,
        "is_enterprise_install": False,
        "authed_user": {
            "id": "U1",
            "scope": "search:read",
            "access_token": "xoxp-1",
            "token_type": "user",
            "refresh_token": "xoxe-user-1",
            "expires_in": 43_200,
        },
    }
    refreshed = {
        "ok": True,
        "access_token": "xoxp-2",
        "token_type": "user",
        "scope": "search:read",
        "refresh_token": "xoxe-user-2",
        "expires_in": 43_200,
    }
    provider.respond(lambda: httpx.Response(200, json=issued))
    started = setup_slack()
    await connect(started.connection)
    clock.shift(timedelta(seconds=43_200))
    provider.respond(lambda: httpx.Response(200, json=refreshed))

    assert await started.connection.token(GRANT, "user") == "xoxp-2"
    assert await started.connection.token(GRANT) == "xoxb-1"
    assert (
        read_form(provider.requests[-1]).items()
        >= {
            "grant_type": "refresh_token",
            "refresh_token": "xoxe-user-1",
        }.items()
    )


async def test_asks_the_human_to_connect_slack_again_on_an_invalid_refresh_token(
    provider: FakeProvider, clock: time_machine.Traveller
) -> None:
    provider.respond(issue_slack)
    started = setup_slack()
    await connect(started.connection)
    provider.respond(
        lambda: httpx.Response(
            200, json={"ok": False, "error": "invalid_refresh_token"}
        )
    )

    clock.shift(HOUR)

    with pytest.raises(AccessRequiredError):
        await started.connection.token(GRANT)


async def test_refuses_a_slack_code_its_answer_marks_not_ok(
    provider: FakeProvider,
) -> None:
    provider.respond(
        lambda: httpx.Response(200, json={"ok": False, "error": "invalid_code"})
    )

    with pytest.raises(
        AgentJamError, match="The provider refused the token request: invalid_code"
    ):
        await connect(setup_slack().connection)


def test_refuses_a_slack_answer_with_no_token() -> None:
    with pytest.raises(
        AgentJamError, match="Slack's token response has no bot or user token"
    ):
        slack_profile.parse_tokens({"ok": True, "team": {"id": "T1"}}, None)


async def test_revokes_each_slack_token_at_auth_revoke_with_its_bearer(
    provider: FakeProvider,
) -> None:
    provider.respond(lambda: httpx.Response(200, json={"ok": True, "revoked": True}))

    await slack_profile.revoke_tokens(Tokens(access_token="xoxp-1"), CLIENT)

    [request] = provider.requests
    assert (request.method, str(request.url)) == ("POST", SLACK_REVOKE_URL)
    assert request.headers["authorization"] == "Bearer xoxp-1"


async def test_raises_when_slack_refuses_a_revocation(provider: FakeProvider) -> None:
    provider.respond(
        lambda: httpx.Response(200, json={"ok": False, "error": "invalid_auth"})
    )

    with pytest.raises(
        AgentJamError, match="Slack refused to revoke the token: invalid_auth"
    ):
        await slack_profile.revoke_tokens(Tokens(access_token="xoxp-1"), CLIENT)


async def test_revokes_each_slack_token_through_the_connection_trying_again_when_slack_refuses(
    provider: FakeProvider,
) -> None:
    provider.respond(issue_slack)
    started = setup_slack()
    await connect(started.connection)
    refusals = [httpx.Response(200, json={"ok": False, "error": "nope"})]
    provider.answer = lambda _: (
        refusals.pop(0) if refusals else httpx.Response(200, json={"ok": True})
    )

    await started.connection.revoke(GRANT.principal)
    bearers = [
        request.headers["authorization"]
        for request in provider.requests
        if str(request.url) == SLACK_REVOKE_URL
    ]

    assert bearers == ["Bearer xoxb-1", "Bearer xoxb-1", "Bearer xoxp-1"]


async def test_connects_a_standard_provider_with_no_account(
    provider: FakeProvider,
) -> None:
    provider.respond(lambda: httpx.Response(200, json={"access_token": "token-1"}))
    started = setup(
        oauth_connection, provider="acme", scopes=["read"], endpoints=STANDARD_ENDPOINTS
    )

    await connect(started.connection)

    assert await started.connection.account(GRANT) is None
    with pytest.raises(ConnectionRevokedError):
        await started.connection.account(SECOND)


async def test_revokes_a_standard_grants_refresh_token_and_raises_when_refused(
    provider: FakeProvider,
) -> None:
    profile = construct_standard_profile(STANDARD_ENDPOINTS)
    provider.respond(lambda: httpx.Response(400))

    with pytest.raises(
        AgentJamError, match=r"The provider refused to revoke the grant \(status 400\)"
    ):
        await profile.revoke_tokens(Tokens(access_token="a", refresh_token="r"), CLIENT)

    assert read_form(provider.requests[0]) == {"token": "r"}


async def test_names_the_status_of_a_refused_standard_request_without_an_error_code(
    provider: FakeProvider,
) -> None:
    provider.respond(lambda: httpx.Response(500, json={}))
    started = setup(
        oauth_connection, provider="acme", scopes=["read"], endpoints=STANDARD_ENDPOINTS
    )

    with pytest.raises(AgentJamError, match="refused the token request: status 500"):
        await connect(started.connection)


async def test_refuses_a_standard_answer_with_no_access_token(
    provider: FakeProvider,
) -> None:
    provider.respond(lambda: httpx.Response(200, json={"token_type": "bearer"}))
    started = setup(
        oauth_connection, provider="acme", scopes=["read"], endpoints=STANDARD_ENDPOINTS
    )

    with pytest.raises(
        AgentJamError, match="The provider's token response has no access_token"
    ):
        await connect(started.connection)


def test_reads_a_standard_tokens_expiry_and_keeps_the_earlier_refresh_token() -> None:
    previous = Tokens(access_token="old", refresh_token="refresh-1")

    renewed = parse_standard_token({"access_token": "new", "expires_in": 60}, previous)
    rotated = parse_standard_token(
        {"access_token": "new", "refresh_token": "refresh-2"}, previous
    )

    assert renewed == Tokens(
        access_token="new",
        refresh_token="refresh-1",
        expires_at=START + timedelta(seconds=60),
    )
    assert rotated == Tokens(access_token="new", refresh_token="refresh-2")
    assert parse_standard_token({"access_token": "new", "expires_in": "60"}) == Tokens(
        access_token="new"
    )
