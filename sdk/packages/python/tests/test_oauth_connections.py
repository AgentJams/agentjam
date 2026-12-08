import asyncio
import base64
import hashlib
import re
from collections.abc import Callable, Iterator, Mapping
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime, timedelta
from typing import Any, cast
from unittest.mock import AsyncMock
from urllib.parse import parse_qsl

import httpx
import pytest
import respx
import time_machine

from agentjam._connections import (
    ConnectionDenied,
    ConnectionEvent,
    ConnectionGrant,
    ConnectionHolder,
    ConnectionReady,
    ConnectionRequired,
    ConnectionRevoked,
    CredentialSource,
    OAuthConnection,
    Readiness,
    UnknownStateError,
    oauth_connection,
)
from agentjam._errors import (
    AccessRequiredError,
    AgentJamError,
    AlreadyConnectedError,
    ConnectionFailedError,
    ConnectionRevokedError,
)
from agentjam._providers import (
    AccountRevocation,
    OAuthClient,
    OAuthEndpoints,
    ParsedTokens,
    TokenError,
    TokenResponse,
    Tokens,
    construct_standard_profile,
    parse_standard_token,
)
from agentjam._relay.base import SecretGrant
from agentjam._secrets import (
    construct_secret_source,
    is_secret_connection,
    is_secret_source,
    secret_connection,
)
from agentjam._signals import Signal
from agentjam._types import (
    Account,
    AllowedRequest,
    CustomConnectionSpec,
    HeaderAuth,
    SecretAuthField,
    SecretConnection,
)
from agentjam.google import google_profile
from agentjam.grafana import grafana_connection
from tests.bound_grants import BoundGrants
from tests.helpers import construct_id_token

START = datetime(2026, 3, 2, 9, tzinfo=UTC)

HOUR = timedelta(hours=1)

GMAIL = "https://www.googleapis.com/auth/gmail.readonly"

CALENDAR = "https://www.googleapis.com/auth/calendar.readonly"

TOKEN_URL = "https://oauth2.googleapis.com/token"

REVOKE_URL = "https://oauth2.googleapis.com/revoke"

REDIRECT_URI = "https://executor.example/oauth/callback"

PRINCIPAL = "alice@example.com"

GRANT = ConnectionGrant(requester="planner", id="task-1", principal=PRINCIPAL)

SECOND = ConnectionGrant(requester="planner", id="task-2", principal=PRINCIPAL)

THIRD = ConnectionGrant(requester="concierge", id="task-3", principal=PRINCIPAL)

BOB = ConnectionGrant(requester="planner", id="task-9", principal="bob")

ALICE = Account(id="1234", name=PRINCIPAL)


def issue(**overrides: Any) -> httpx.Response:
    body = {
        "access_token": "access-1",
        "refresh_token": "refresh-1",
        "expires_in": 3600,
        "scope": GMAIL,
        "id_token": construct_id_token({"sub": "1234", "email": PRINCIPAL}),
        **overrides,
    }

    return httpx.Response(200, json=body)


def read_form(request: httpx.Request) -> dict[str, str]:
    return dict(parse_qsl(request.content.decode()))


class FakeProvider:
    """Answers every OAuth request with `answer`, which tests swap, recording each request."""

    def __init__(self) -> None:
        self.requests: list[httpx.Request] = []
        self.answer: Callable[[httpx.Request], httpx.Response] = self.answer_google

    def answer_google(self, request: httpx.Request) -> httpx.Response:
        return httpx.Response(200) if str(request.url) == REVOKE_URL else issue()

    def respond(self, response: Callable[[], httpx.Response]) -> None:
        self.answer = lambda _: response()

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)

        return self.answer(request)

    def list_requests(self, url: str) -> list[httpx.Request]:
        return [request for request in self.requests if str(request.url) == url]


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


def construct_grants() -> BoundGrants:
    return BoundGrants(principal=PRINCIPAL, principals={BOB.id: BOB.principal})


def setup(grants: BoundGrants | None = None, **options: Any) -> Setup:
    grants = grants or construct_grants()
    defaults: dict[str, Any] = {
        "provider": "google",
        "scopes": [GMAIL],
        "profile": google_profile,
        "client_id": "client-id",
        "client_secret": "client-secret",
        "redirect_uri": REDIRECT_URI,
    }
    started = Setup(grants.bind(oauth_connection(**(defaults | options))), grants)
    started.connection.watch(started.events.append)

    return started


def construct_redirect(url: str | None, query: str = "code=code-1") -> str:
    assert url is not None, "Expected an authorization URL"
    state = httpx.URL(url).params["state"]

    return f"/oauth/callback?{query}&state={state}"


async def consent(
    connection: OAuthConnection,
    query: str = "code=code-1",
    grant: ConnectionGrant = GRANT,
) -> str:
    return construct_redirect(await connection.authorize(grant), query)


async def connect(
    connection: OAuthConnection, grant: ConnectionGrant = GRANT
) -> ConnectionGrant:
    return await connection.callback(await consent(connection, grant=grant))


def construct_ready(grant: ConnectionGrant) -> ConnectionReady:
    return ConnectionReady(provider="google", grant=grant, account=ALICE)


def read_chat_error(_: httpx.Response, body: TokenResponse) -> TokenError | None:
    return TokenError(code=str(body["error"])) if body.get("ok") is False else None


CHAT_ENDPOINTS = OAuthEndpoints(
    authorize="https://chat.example/oauth/authorize",
    token="https://chat.example/api/oauth.access",
)

CHAT_PROFILE = replace(
    construct_standard_profile(CHAT_ENDPOINTS),
    pkce=False,
    lost_grant_errors=["invalid_refresh_token"],
    construct_authorize_params=lambda scopes: {
        "scope": ",".join(scopes.get("default", []))
    },
    read_error=read_chat_error,
)


def issue_chat(**overrides: Any) -> httpx.Response:
    body = {
        "ok": True,
        "access_token": "xoxb-1",
        "scope": "chat:write,channels:history",
    }

    return httpx.Response(200, json={**body, **overrides})


def setup_chat(**options: Any) -> Setup:
    return setup(
        **{
            "provider": "chat",
            "scopes": ["chat:write", "channels:history"],
            "profile": CHAT_PROFILE,
            **options,
        }
    )


def split_scopes(scope: object) -> list[str]:
    return str(scope).split(",")


def parse_team_tokens(
    body: TokenResponse, previous: Mapping[str, Tokens] | None
) -> ParsedTokens:
    earlier = previous or {}
    if body.get("token_type") == "user":
        return ParsedTokens(
            tokens={"user": parse_standard_token(body, earlier.get("user"))}
        )

    user = body.get("authed_user") or {}
    team = body.get("team")
    tokens = {"bot": parse_standard_token(body, earlier.get("bot"))}
    scopes = {"bot": split_scopes(body.get("scope"))}
    if user.get("access_token"):
        tokens["user"] = parse_standard_token(user, earlier.get("user"))

    if user.get("scope"):
        scopes["user"] = split_scopes(user["scope"])

    account = Account(id=team["id"], subject=str(user.get("id"))) if team else None

    return ParsedTokens(tokens=tokens, scopes=scopes, account=account)


TEAM_PROFILE = replace(
    CHAT_PROFILE,
    endpoints=OAuthEndpoints(
        authorize="https://team.example/oauth/authorize",
        token="https://team.example/api/oauth.access",
    ),
    default_token="bot",
    shared_tokens=["bot"],
    construct_authorize_params=lambda scopes: {
        "scope": ",".join(scopes.get("bot", [])),
        "user_scope": ",".join(scopes.get("user", [])),
    },
    parse_tokens=parse_team_tokens,
)


def issue_team(**overrides: Any) -> httpx.Response:
    body = {
        "ok": True,
        "access_token": "xoxb-1",
        "refresh_token": "xoxe-b1",
        "expires_in": 3600,
        "scope": "chat:write",
        "team": {"id": "T1"},
        "authed_user": {
            "id": "U1",
            "access_token": "xoxp-1",
            "refresh_token": "xoxe-u1",
            "expires_in": 3600,
            "scope": "search:read",
        },
    }

    return httpx.Response(200, json={**body, **overrides})


def issue_bob() -> httpx.Response:
    return issue_team(
        authed_user={"id": "U2", "access_token": "xoxp-2", "scope": "search:read"}
    )


def setup_team(grants: BoundGrants | None = None, **options: Any) -> Setup:
    return setup(
        grants,
        **{
            "provider": "team",
            "scopes": {"bot": ["chat:write"], "user": ["search:read"]},
            "profile": TEAM_PROFILE,
            **options,
        },
    )


def list_revoked(revoke_tokens: AsyncMock) -> list[str]:
    return [call.args[0].access_token for call in revoke_tokens.call_args_list]


async def test_builds_a_google_authorization_url_with_the_scopes_a_state_and_a_pkce_challenge(
    provider: FakeProvider,
) -> None:
    started = setup()

    url = httpx.URL(await started.connection.authorize(GRANT) or "")

    assert (
        f"{url.scheme}://{url.host}{url.path}"
        == "https://accounts.google.com/o/oauth2/v2/auth"
    )
    assert dict(url.params) | {"state": "", "code_challenge": ""} == {
        "response_type": "code",
        "client_id": "client-id",
        "redirect_uri": REDIRECT_URI,
        "scope": f"{GMAIL} openid email",
        "access_type": "offline",
        "prompt": "consent",
        "include_granted_scopes": "true",
        "code_challenge_method": "S256",
        "state": "",
        "code_challenge": "",
    }
    assert re.fullmatch(r"google\.[\w-]{22}", url.params["state"])


async def test_exchanges_the_callbacks_code_with_the_pkce_verifier_and_reports_the_grant_ready(
    provider: FakeProvider,
) -> None:
    started = setup()
    callback = await consent(started.connection)

    assert await started.connection.callback(callback) == GRANT

    [request] = provider.requests
    assert str(request.url) == TOKEN_URL
    assert (
        read_form(request).items()
        >= {
            "grant_type": "authorization_code",
            "code": "code-1",
            "client_id": "client-id",
            "client_secret": "client-secret",
            "redirect_uri": REDIRECT_URI,
        }.items()
    )
    assert started.events == [construct_ready(GRANT)]
    assert await started.connection.token(GRANT) == "access-1"
    assert len(provider.requests) == 1


async def test_sends_the_verifier_whose_hash_is_the_authorization_urls_challenge(
    provider: FakeProvider,
) -> None:
    started = setup()
    url = httpx.URL(await started.connection.authorize(GRANT) or "")

    await started.connection.callback(
        f"{REDIRECT_URI}?code=code-1&state={url.params['state']}"
    )

    verifier = read_form(provider.requests[0])["code_verifier"]
    digest = hashlib.sha256(verifier.encode()).digest()
    assert (
        base64.urlsafe_b64encode(digest).rstrip(b"=").decode()
        == url.params["code_challenge"]
    )


async def test_refuses_a_callback_that_answers_no_pending_authorization(
    provider: FakeProvider,
) -> None:
    started = setup()

    with pytest.raises(AgentJamError, match="no pending authorization"):
        await started.connection.callback("/oauth/callback?code=code-1&state=forged")


async def test_tells_a_human_who_opens_a_completed_link_again_that_the_account_is_already_connected(
    provider: FakeProvider,
) -> None:
    started = setup()
    callback = await consent(started.connection)
    await started.connection.callback(callback)

    with pytest.raises(
        AlreadyConnectedError, match=r"^The google account is already connected$"
    ):
        await started.connection.callback(callback)

    assert started.events == [construct_ready(GRANT)]
    assert len(provider.requests) == 1


async def test_forgets_a_completed_link_once_it_expires_answering_it_as_unknown(
    provider: FakeProvider, clock: time_machine.Traveller
) -> None:
    started = setup()
    callback = await consent(started.connection)
    await started.connection.callback(callback)

    clock.shift(HOUR)

    with pytest.raises(UnknownStateError):
        await started.connection.callback(callback)


async def test_keeps_a_link_open_when_its_callback_brings_no_code(
    provider: FakeProvider,
) -> None:
    started = setup()
    url = await started.connection.authorize(GRANT)

    with pytest.raises(AgentJamError, match="The OAuth callback has no code"):
        await started.connection.callback(construct_redirect(url, "scope=email"))

    assert await started.connection.callback(construct_redirect(url)) == GRANT


async def test_refuses_and_forgets_an_authorization_the_human_finishes_after_it_expired(
    provider: FakeProvider, clock: time_machine.Traveller
) -> None:
    started = setup()
    callback = await consent(started.connection)

    clock.shift(HOUR)

    with pytest.raises(AgentJamError, match="expired"):
        await started.connection.callback(callback)

    with pytest.raises(UnknownStateError):
        await started.connection.callback(callback)

    assert provider.requests == []
    assert started.events == []


async def test_reports_a_proposal_denied_when_the_human_denies_access(
    provider: FakeProvider,
) -> None:
    started = setup()
    callback = await consent(started.connection, "error=access_denied")

    with pytest.raises(
        AgentJamError, match=r"The human denied access \(access_denied\)"
    ):
        await started.connection.callback(callback)

    assert started.events == [
        ConnectionDenied(
            provider="google",
            grant=GRANT,
            reason="The human denied access (access_denied)",
        )
    ]
    assert provider.requests == []


async def test_denies_no_proposal_at_a_link_the_human_already_completed(
    provider: FakeProvider,
) -> None:
    started = setup()
    url = await started.connection.authorize(GRANT)
    await started.connection.callback(construct_redirect(url))

    with pytest.raises(
        AgentJamError, match=r"The human denied access \(access_denied\)"
    ):
        await started.connection.callback(
            construct_redirect(url, "error=access_denied")
        )

    assert started.events == [construct_ready(GRANT)]
    assert await started.connection.token(GRANT) == "access-1"


async def test_connects_no_proposal_at_a_link_the_human_denied(
    provider: FakeProvider,
) -> None:
    started = setup()
    url = await started.connection.authorize(GRANT)
    with pytest.raises(AgentJamError, match="denied"):
        await started.connection.callback(
            construct_redirect(url, "error=access_denied")
        )

    with pytest.raises(
        AgentJamError, match="No task waits on this authorization any more"
    ):
        await started.connection.callback(construct_redirect(url))

    assert [event.type for event in started.events] == ["denied"]


async def test_reopens_the_link_whose_code_exchange_failed_for_every_proposal_waiting_on_it(
    provider: FakeProvider,
) -> None:
    started = setup()
    first = await started.connection.authorize(GRANT)
    await started.connection.authorize(SECOND)
    provider.respond(lambda: httpx.Response(500, json={"error": "server_error"}))

    with pytest.raises(ConnectionFailedError) as failure:
        await started.connection.callback(construct_redirect(first))

    assert failure.value.provider == "google"
    assert (
        failure.value.reason == "The provider refused the token request: server_error"
    )
    assert failure.value.url == first
    assert await started.connection.authorize(SECOND) == first
    assert started.events == []

    provider.answer = provider.answer_google

    assert await started.connection.callback(construct_redirect(first)) == GRANT
    assert started.events == [construct_ready(GRANT), construct_ready(SECOND)]


async def test_revokes_a_first_grant_missing_some_scopes_asking_the_human_to_consent_again(
    provider: FakeProvider,
) -> None:
    started = setup(scopes=[GMAIL, CALENDAR], revoke_on_end=True)
    first = await started.connection.authorize(GRANT)

    with pytest.raises(AgentJamError, match="must consent again at a new link"):
        await started.connection.callback(construct_redirect(first))

    [required] = started.events
    assert isinstance(required, ConnectionRequired)
    assert (required.grant, required.reason) == (
        GRANT,
        "Grant every permission the link asks for",
    )
    assert read_form(provider.list_requests(REVOKE_URL)[0]) == {"token": "refresh-1"}
    assert await started.connection.list_grants() == []

    provider.respond(lambda: issue(scope=f"{GMAIL} {CALENDAR}"))
    await started.connection.callback(construct_redirect(required.url))

    assert required.url != first
    assert httpx.URL(required.url).params["scope"] == f"{GMAIL} {CALENDAR} openid email"
    assert started.events[-1] == construct_ready(GRANT)
    assert await started.connection.authorize(SECOND) is None


async def test_still_denies_a_proposal_whose_human_denies_consent_at_the_new_link(
    provider: FakeProvider,
) -> None:
    started = setup(scopes=[GMAIL, CALENDAR])
    with pytest.raises(AgentJamError):
        await started.connection.callback(await consent(started.connection))

    [required] = started.events
    assert isinstance(required, ConnectionRequired)

    with pytest.raises(AgentJamError, match="denied"):
        await started.connection.callback(
            construct_redirect(required.url, "error=access_denied")
        )

    assert [event.type for event in started.events] == ["required", "denied"]


async def test_lets_a_later_proposal_reuse_an_approved_grant_without_asking_again(
    provider: FakeProvider,
) -> None:
    started = setup()
    await connect(started.connection)

    assert await started.connection.authorize(SECOND) is None
    assert await started.connection.token(SECOND) == "access-1"
    assert len(provider.requests) == 1


async def test_adds_every_concurrent_reuse_to_the_grant(provider: FakeProvider) -> None:
    started = setup()
    await connect(started.connection)
    third = ConnectionGrant(requester="planner", id="task-3", principal=PRINCIPAL)

    await asyncio.gather(
        started.connection.authorize(SECOND), started.connection.authorize(third)
    )

    assert await started.connection.token(SECOND) == "access-1"
    assert await started.connection.token(third) == "access-1"


async def test_asks_for_consent_again_when_the_grant_lacks_a_scope_requesting_the_ones_it_has(
    provider: FakeProvider,
) -> None:
    grants = construct_grants()
    inbox = setup(grants).connection
    planner = setup(grants, scopes=[CALENDAR]).connection
    await connect(inbox)
    provider.respond(
        lambda: issue(access_token="access-2", scope=f"{GMAIL} {CALENDAR}")
    )

    url = await planner.authorize(SECOND)
    await planner.callback(construct_redirect(url))

    assert httpx.URL(url or "").params["scope"] == f"{GMAIL} {CALENDAR} openid email"
    assert await inbox.token(GRANT) == "access-2"
    assert await planner.token(SECOND) == "access-2"
    assert await inbox.authorize(SECOND) is None
    assert provider.list_requests(REVOKE_URL) == []


async def test_keeps_the_grant_when_the_human_denies_or_narrows_a_wider_consent(
    provider: FakeProvider,
) -> None:
    grants = construct_grants()
    inbox = setup(grants).connection
    planner = setup(grants, scopes=[CALENDAR])
    await connect(inbox)

    with pytest.raises(AgentJamError, match="denied"):
        await planner.connection.callback(
            construct_redirect(
                await planner.connection.authorize(SECOND), "error=access_denied"
            )
        )

    provider.respond(lambda: issue(access_token="access-2"))
    with pytest.raises(AgentJamError, match="didn't grant every scope"):
        await planner.connection.callback(
            construct_redirect(await planner.connection.authorize(SECOND))
        )

    assert [
        (event.type, getattr(event, "grant", None)) for event in planner.events
    ] == [
        ("denied", SECOND),
        ("required", SECOND),
    ]
    assert provider.list_requests(REVOKE_URL) == []
    assert await inbox.token(GRANT) == "access-2"
    with pytest.raises(ConnectionRevokedError):
        await planner.connection.token(SECOND)


async def test_lets_another_requester_delegating_for_the_same_principal_reuse_the_grant(
    provider: FakeProvider,
) -> None:
    started = setup()
    delegated = ConnectionGrant(requester="concierge", id="task-1", principal=PRINCIPAL)
    await connect(started.connection)

    assert await started.connection.authorize(delegated) is None
    assert await started.connection.token(delegated) == "access-1"


async def test_keeps_each_principals_grant_apart(provider: FakeProvider) -> None:
    started = setup()
    await connect(started.connection)

    assert (await started.connection.authorize(BOB) or "").startswith(
        "https://accounts.google.com/"
    )
    with pytest.raises(ConnectionRevokedError, match="isn't connected for this task"):
        await started.connection.token(BOB)


async def test_refuses_a_token_to_a_proposal_that_doesnt_use_the_grant(
    provider: FakeProvider,
) -> None:
    started = setup()
    await connect(started.connection)

    with pytest.raises(ConnectionRevokedError):
        await started.connection.token(SECOND)


async def test_revokes_the_grant_once_its_last_proposal_releases_it_with_revoke_on_end(
    provider: FakeProvider,
) -> None:
    started = setup(revoke_on_end=True)
    await connect(started.connection)
    await started.connection.authorize(SECOND)

    await started.connection.release(GRANT)

    assert provider.list_requests(REVOKE_URL) == []
    assert await started.connection.token(SECOND) == "access-1"
    with pytest.raises(ConnectionRevokedError):
        await started.connection.token(GRANT)

    await started.connection.release(SECOND)
    await started.connection.release(SECOND)

    [revocation] = provider.list_requests(REVOKE_URL)
    assert read_form(revocation) == {"token": "refresh-1"}
    assert await started.connection.list_grants() == []
    assert [event.type for event in started.events] == ["ready"]


async def test_keeps_a_released_grant_for_later_proposals_by_default(
    provider: FakeProvider,
) -> None:
    started = setup()
    await connect(started.connection)

    await started.connection.release(GRANT)

    assert provider.list_requests(REVOKE_URL) == []
    with pytest.raises(ConnectionRevokedError):
        await started.connection.token(GRANT)

    assert await started.connection.authorize(SECOND) is None
    assert await started.connection.token(SECOND) == "access-1"


async def test_revokes_the_principals_grant_for_every_proposal_when_the_executor_removes_it(
    provider: FakeProvider,
) -> None:
    started = setup()
    await connect(started.connection)
    await started.connection.authorize(SECOND)
    await started.connection.authorize(
        ConnectionGrant(requester="concierge", id="t", principal=PRINCIPAL)
    )

    await started.connection.revoke(PRINCIPAL)

    assert len(provider.list_requests(REVOKE_URL)) == 1
    assert await started.connection.list_grants() == []
    assert started.events[-1] == ConnectionRevoked(
        provider="google",
        principal=PRINCIPAL,
        requesters=["planner", "concierge"],
        holders=[
            ConnectionHolder(requester="planner", id="task-1"),
            ConnectionHolder(requester="planner", id="task-2"),
            ConnectionHolder(requester="concierge", id="t"),
        ],
        reason="The executor removed the connection",
        account=ALICE,
    )
    for holder in [GRANT, SECOND]:
        with pytest.raises(ConnectionRevokedError, match="isn't connected"):
            await started.connection.token(holder)


async def test_gives_concurrent_proposals_one_link_and_readies_them_all_once_connected(
    provider: FakeProvider,
) -> None:
    started = setup()

    link, again = await asyncio.gather(
        started.connection.authorize(GRANT), started.connection.authorize(SECOND)
    )
    await started.connection.callback(construct_redirect(link))

    assert again == link
    assert started.events == [construct_ready(GRANT), construct_ready(SECOND)]
    assert await started.connection.token(SECOND) == "access-1"


async def test_mints_one_wider_link_for_scopes_the_pending_one_lacks_readying_every_proposal(
    provider: FakeProvider,
) -> None:
    grants = construct_grants()
    inbox = setup(grants).connection
    planner = setup(grants, scopes=[CALENDAR])
    provider.respond(lambda: issue(scope=f"{GMAIL} {CALENDAR}"))

    narrow = await inbox.authorize(GRANT)
    wide = await planner.connection.authorize(SECOND)
    await planner.connection.callback(construct_redirect(wide))

    assert wide != narrow
    assert httpx.URL(wide or "").params["scope"] == f"{GMAIL} {CALENDAR} openid email"
    assert planner.events == [construct_ready(GRANT), construct_ready(SECOND)]
    assert await inbox.token(GRANT) == "access-1"
    assert await planner.connection.token(SECOND) == "access-1"


async def test_readies_only_the_proposals_an_earlier_narrower_link_covers(
    provider: FakeProvider,
) -> None:
    grants = construct_grants()
    inbox = setup(grants)
    planner = setup(grants, scopes=[CALENDAR]).connection

    narrow = await inbox.connection.authorize(GRANT)
    wide = await planner.authorize(SECOND)
    await inbox.connection.callback(construct_redirect(narrow))

    assert inbox.events == [construct_ready(GRANT)]
    assert await planner.authorize(THIRD) == wide
    with pytest.raises(ConnectionRevokedError):
        await planner.token(SECOND)


async def test_denies_every_proposal_waiting_on_a_link_the_human_denies(
    provider: FakeProvider,
) -> None:
    started = setup()
    link = await started.connection.authorize(GRANT)
    await started.connection.authorize(SECOND)

    with pytest.raises(AgentJamError, match="denied"):
        await started.connection.callback(
            construct_redirect(link, "error=access_denied")
        )

    assert [
        (event.type, getattr(event, "grant", None)) for event in started.events
    ] == [
        ("denied", GRANT),
        ("denied", SECOND),
    ]


async def test_links_a_connected_task_to_a_fresh_consent_for_access_it_still_lacks(
    provider: FakeProvider,
) -> None:
    started = setup()
    await connect(started.connection)

    access = await started.connection.construct_access_url(GRANT)
    await started.connection.callback(construct_redirect(access, "code=code-2"))

    assert httpx.URL(access).params["scope"] == f"{GMAIL} openid email"
    assert started.events == [construct_ready(GRANT), construct_ready(GRANT)]


async def test_links_a_task_to_the_access_url_its_connection_was_given(
    provider: FakeProvider,
) -> None:
    access_url = "https://admin.example/apps/inbox"
    started = setup(access_url=access_url)
    await connect(started.connection)

    assert await started.connection.construct_access_url(GRANT) == access_url


async def test_mints_a_new_link_once_the_pending_one_expired_carrying_over_the_proposals_it_held(
    provider: FakeProvider, clock: time_machine.Traveller
) -> None:
    started = setup()
    expired = await started.connection.authorize(GRANT)

    clock.shift(HOUR)
    link = await started.connection.authorize(SECOND)
    await started.connection.callback(construct_redirect(link))

    assert link != expired
    assert started.events == [construct_ready(GRANT), construct_ready(SECOND)]


async def test_refreshes_an_expiring_token_once_for_concurrent_callers_keeping_the_refresh_token(
    provider: FakeProvider, clock: time_machine.Traveller
) -> None:
    started = setup()
    await connect(started.connection)
    await started.connection.authorize(SECOND)
    provider.respond(
        lambda: httpx.Response(
            200, json={"access_token": "access-2", "expires_in": 3600}
        )
    )

    clock.shift(HOUR)
    first, second = await asyncio.gather(
        started.connection.token(GRANT), started.connection.token(SECOND)
    )

    assert first == second == "access-2"
    assert len(provider.requests) == 2
    assert read_form(provider.requests[1]) == {
        "client_id": "client-id",
        "client_secret": "client-secret",
        "grant_type": "refresh_token",
        "refresh_token": "refresh-1",
    }

    clock.shift(HOUR)
    provider.respond(lambda: httpx.Response(200, json={"access_token": "access-3"}))

    assert await started.connection.token(GRANT) == "access-3"
    assert read_form(provider.requests[2])["refresh_token"] == "refresh-1"


async def test_asks_the_human_to_connect_again_once_the_provider_refuses_its_refresh_token(
    provider: FakeProvider, clock: time_machine.Traveller
) -> None:
    started = setup()
    await connect(started.connection)
    provider.respond(lambda: httpx.Response(400, json={"error": "invalid_grant"}))

    clock.shift(HOUR)

    with pytest.raises(AccessRequiredError):
        await started.connection.token(GRANT)

    [lost] = started.grants.lost
    assert (lost.principal, lost.holders) == (
        PRINCIPAL,
        [ConnectionHolder(requester="planner", id="task-1")],
    )
    assert [event.type for event in started.events] == ["ready"]
    with pytest.raises(AccessRequiredError):
        await started.connection.token(GRANT)


@pytest.fixture
def instant_retries(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("agentjam._connections.compute_backoff", lambda *_: 0)


@pytest.mark.usefixtures("instant_retries")
async def test_keeps_a_grant_through_a_refresh_the_provider_keeps_failing_to_answer(
    provider: FakeProvider, clock: time_machine.Traveller
) -> None:
    started = setup()
    await connect(started.connection)
    provider.respond(
        lambda: httpx.Response(
            503,
            json={"error": "temporarily_unavailable", "error_description": "Try later"},
        )
    )

    clock.shift(HOUR)

    with pytest.raises(AgentJamError, match="Try later"):
        await started.connection.token(GRANT)

    assert len(provider.requests) == 5
    assert [event.type for event in started.events] == ["ready"]


@pytest.mark.usefixtures("instant_retries")
async def test_retries_a_refresh_the_provider_failed_to_answer_such_as_with_a_503_page_or_a_dropped_connection(
    provider: FakeProvider, clock: time_machine.Traveller
) -> None:
    started = setup()
    await connect(started.connection)

    def drop_connection() -> httpx.Response:
        raise httpx.ConnectError("dropped")

    answers: list[Callable[[], httpx.Response]] = [
        lambda: httpx.Response(503, text="<html>Busy</html>"),
        drop_connection,
        lambda: httpx.Response(
            200, json={"access_token": "access-2", "expires_in": 3600}
        ),
    ]
    provider.respond(lambda: answers.pop(0)())

    clock.shift(HOUR)

    assert await started.connection.token(GRANT) == "access-2"
    assert len(provider.requests) == 4


async def test_doesnt_retry_a_refresh_the_provider_refused(
    provider: FakeProvider, clock: time_machine.Traveller
) -> None:
    started = setup()
    await connect(started.connection)
    provider.respond(lambda: httpx.Response(401, json={"error": "invalid_client"}))

    clock.shift(HOUR)

    with pytest.raises(AgentJamError, match="invalid_client"):
        await started.connection.token(GRANT)

    assert len(provider.requests) == 2


async def test_runs_a_provider_from_its_endpoints_and_needs_either_endpoints_or_a_profile(
    provider: FakeProvider,
) -> None:
    with pytest.raises(AgentJamError, match="takes either endpoints or a profile"):
        setup(provider="dropbox", profile=None)

    started = setup(
        provider="dropbox",
        scopes=["files.content.read"],
        profile=None,
        endpoints=OAuthEndpoints(
            authorize="https://www.dropbox.com/oauth2/authorize",
            token="https://api.dropboxapi.com/oauth2/token",
        ),
    )
    provider.respond(lambda: httpx.Response(200, json={"access_token": "sl.1"}))

    url = httpx.URL(await started.connection.authorize(GRANT) or "")
    await started.connection.callback(construct_redirect(str(url)))
    await started.connection.release(GRANT)

    assert (
        f"{url.scheme}://{url.host}{url.path}"
        == "https://www.dropbox.com/oauth2/authorize"
    )
    assert "access_type" not in url.params
    assert len(provider.requests) == 1


async def test_stops_calling_a_listener_once_it_unsubscribes(
    provider: FakeProvider,
) -> None:
    started = setup()
    heard: list[ConnectionEvent] = []
    stop = started.connection.watch(heard.append)

    stop()
    await connect(started.connection)

    assert heard == []


async def test_is_a_credential_source_with_every_capability(
    provider: FakeProvider,
) -> None:
    connection = setup().connection

    assert isinstance(connection, CredentialSource)
    assert connection.scopes == {"default": [GMAIL]}
    assert connection.revoke_on_end is False


async def test_refuses_a_code_a_custom_profile_reads_as_refused_despite_a_successful_status(
    provider: FakeProvider,
) -> None:
    started = setup_chat()
    provider.respond(
        lambda: httpx.Response(200, json={"ok": False, "error": "invalid_code"})
    )

    url = await started.connection.authorize(GRANT)

    with pytest.raises(
        AgentJamError, match="The provider refused the token request: invalid_code"
    ):
        await started.connection.callback(construct_redirect(url))

    assert await started.connection.authorize(GRANT) == url
    assert started.events == []


async def test_builds_the_authorization_url_from_the_profiles_params_without_pkce_when_its_off(
    provider: FakeProvider,
) -> None:
    started = setup_chat()
    provider.respond(issue_chat)

    url = httpx.URL(await started.connection.authorize(GRANT) or "")
    await started.connection.callback(construct_redirect(str(url)))

    assert f"{url.scheme}://{url.host}{url.path}" == CHAT_ENDPOINTS.authorize
    assert url.params["scope"] == "chat:write,channels:history"
    assert "code_challenge" not in url.params
    assert "code_verifier" not in read_form(provider.requests[0])
    assert await started.connection.token(GRANT) == "xoxb-1"


async def test_completes_the_account_the_token_response_names_with_the_providers(
    provider: FakeProvider,
) -> None:
    async def fetch_account(tokens: Tokens, named: Account | None) -> Account:
        return Account(id=named.id if named else "", subject="U1")

    def parse_tokens(
        body: TokenResponse, previous: Mapping[str, Tokens] | None
    ) -> ParsedTokens:
        return ParsedTokens(
            tokens={"default": parse_standard_token(body)}, account=Account(id="T1")
        )

    fetch = AsyncMock(side_effect=fetch_account)
    profile = replace(CHAT_PROFILE, parse_tokens=parse_tokens, fetch_account=fetch)
    started = setup_chat(profile=profile)
    provider.respond(issue_chat)

    await connect(started.connection)

    assert await started.connection.account(GRANT) == Account(id="T1", subject="U1")
    fetch.assert_awaited_once_with(Tokens(access_token="xoxb-1"), Account(id="T1"))


USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo"


def answer_without_id_token(
    userinfo: httpx.Response,
) -> Callable[[httpx.Request], httpx.Response]:
    return lambda request: (
        userinfo if str(request.url) == USERINFO_URL else issue(id_token=None)
    )


async def test_names_the_account_the_google_id_token_names(
    provider: FakeProvider,
) -> None:
    started = setup()
    await connect(started.connection)

    assert await started.connection.account(GRANT) == Account(id="1234", name=PRINCIPAL)
    assert provider.list_requests(USERINFO_URL) == []


async def test_asks_googles_userinfo_endpoint_for_the_account_without_an_id_token(
    provider: FakeProvider,
) -> None:
    userinfo = httpx.Response(200, json={"sub": "5678", "email": "ada@example.com"})
    provider.answer = answer_without_id_token(userinfo)
    started = setup()

    await connect(started.connection)

    [request] = provider.list_requests(USERINFO_URL)
    assert request.headers["authorization"] == "Bearer access-1"
    assert await started.connection.account(GRANT) == Account(
        id="5678", name="ada@example.com"
    )


async def test_refuses_the_consent_when_google_wont_name_the_account(
    provider: FakeProvider,
) -> None:
    provider.answer = answer_without_id_token(httpx.Response(401))
    started = setup()
    url = await started.connection.authorize(GRANT)

    with pytest.raises(
        AgentJamError,
        match=r"Google refused to name the connected account \(status 401\)",
    ):
        await started.connection.callback(construct_redirect(url))

    assert await started.connection.authorize(GRANT) == url
    assert started.events == []


async def test_asks_the_human_to_connect_again_on_one_of_the_profiles_lost_grant_errors(
    provider: FakeProvider, clock: time_machine.Traveller
) -> None:
    started = setup_chat()
    provider.respond(lambda: issue_chat(refresh_token="xoxe-1", expires_in=3600))
    await connect(started.connection)
    provider.respond(
        lambda: httpx.Response(
            200, json={"ok": False, "error": "invalid_refresh_token"}
        )
    )

    clock.shift(HOUR)

    with pytest.raises(AccessRequiredError):
        await started.connection.token(GRANT)

    [lost] = started.grants.lost
    assert lost.principal == PRINCIPAL


async def test_revokes_through_the_profile_with_the_clients_credentials(
    provider: FakeProvider,
) -> None:
    revoke_tokens = AsyncMock()
    started = setup_chat(profile=replace(CHAT_PROFILE, revoke_tokens=revoke_tokens))
    provider.respond(issue_chat)
    await connect(started.connection)

    await started.connection.revoke(PRINCIPAL)

    revoke_tokens.assert_awaited_with(
        Tokens(access_token="xoxb-1"),
        OAuthClient(client_id="client-id", client_secret="client-secret"),
    )


async def test_refuses_both_a_profile_and_endpoints() -> None:
    with pytest.raises(AgentJamError, match="takes either endpoints or a profile"):
        setup_chat(endpoints=CHAT_ENDPOINTS)


async def test_requests_each_tokens_scopes_and_connects_every_token_with_its_account(
    provider: FakeProvider,
) -> None:
    provider.respond(issue_team)
    started = setup_team()

    url = httpx.URL(await started.connection.authorize(GRANT) or "")
    await started.connection.callback(construct_redirect(str(url)))

    assert (url.params["scope"], url.params["user_scope"]) == (
        "chat:write",
        "search:read",
    )
    assert await started.connection.token(GRANT) == "xoxb-1"
    assert await started.connection.token(GRANT, "user") == "xoxp-1"
    assert await started.connection.account(GRANT) == Account(id="T1", subject="U1")


def test_grants_scopes_passed_as_a_list_to_the_profiles_default_token() -> None:
    assert setup_team(scopes=["chat:write"]).connection.scopes == {
        "bot": ["chat:write"]
    }
    assert setup().connection.scopes == {"default": [GMAIL]}


async def test_refreshes_each_token_on_its_own_keeping_the_others(
    provider: FakeProvider, clock: time_machine.Traveller
) -> None:
    provider.respond(issue_team)
    started = setup_team()
    await connect(started.connection)
    provider.respond(
        lambda: httpx.Response(
            200,
            json={
                "ok": True,
                "token_type": "user",
                "access_token": "xoxp-9",
                "expires_in": 3600,
            },
        )
    )

    clock.shift(HOUR)

    assert await started.connection.token(GRANT, "user") == "xoxp-9"
    assert read_form(provider.requests[1])["refresh_token"] == "xoxe-u1"

    provider.respond(lambda: issue_team(access_token="xoxb-9", authed_user=None))

    assert await started.connection.token(GRANT) == "xoxb-9"
    assert read_form(provider.requests[2])["refresh_token"] == "xoxe-b1"
    assert await started.connection.token(GRANT, "user") == "xoxp-9"


async def test_refuses_a_token_the_grant_doesnt_hold_or_a_refresh_that_doesnt_renew_it(
    provider: FakeProvider, clock: time_machine.Traveller
) -> None:
    provider.respond(issue_team)
    started = setup_team()
    await connect(started.connection)
    provider.respond(
        lambda: httpx.Response(
            200, json={"ok": True, "token_type": "user", "access_token": "xoxp-9"}
        )
    )

    clock.shift(HOUR)

    with pytest.raises(
        AgentJamError, match='The team grant has no token named "admin"'
    ):
        await started.connection.token(GRANT, "admin")

    with pytest.raises(
        AgentJamError, match='refresh response has no token named "bot"'
    ):
        await started.connection.token(GRANT)


async def test_keeps_a_token_that_a_wider_consent_for_the_same_account_leaves_out(
    provider: FakeProvider,
) -> None:
    provider.respond(issue_team)
    grants = construct_grants()
    inbox = setup_team(grants).connection
    wider = setup_team(
        grants, scopes={"bot": ["chat:write", "channels:history"]}
    ).connection
    await connect(inbox)
    provider.respond(
        lambda: issue_team(
            access_token="xoxb-2",
            scope="chat:write,channels:history",
            authed_user={"id": "U1"},
        )
    )

    await wider.callback(construct_redirect(await wider.authorize(SECOND)))

    assert await inbox.token(GRANT) == "xoxb-2"
    assert await inbox.token(GRANT, "user") == "xoxp-1"
    assert await inbox.authorize(SECOND) is None


async def test_drops_the_earlier_accounts_tokens_when_the_human_connects_another_account(
    provider: FakeProvider,
) -> None:
    provider.respond(issue_team)
    grants = construct_grants()
    inbox = setup_team(grants).connection
    wider = setup_team(
        grants, scopes={"bot": ["chat:write", "channels:history"]}
    ).connection
    await connect(inbox)
    provider.respond(
        lambda: issue_team(
            access_token="xoxb-2",
            scope="chat:write,channels:history",
            team={"id": "T2"},
            authed_user={"id": "U1"},
        )
    )

    await wider.callback(construct_redirect(await wider.authorize(SECOND)))
    await inbox.revoke_account(AccountRevocation(id="T1", reason="Uninstalled"))

    assert await wider.token(SECOND) == "xoxb-2"
    with pytest.raises(AgentJamError, match='no token named "user"'):
        await wider.token(SECOND, "user")

    account = await wider.account(SECOND)
    assert account is not None
    assert account.id == "T2"
    assert [granted.account.id for granted in await wider.accounts(SECOND)] == ["T2"]


async def test_revokes_an_accounts_shared_token_only_once_its_last_humans_grant_ends(
    provider: FakeProvider,
) -> None:
    revoke_tokens = AsyncMock()
    provider.respond(issue_team)
    started = setup_team(
        revoke_on_end=True, profile=replace(TEAM_PROFILE, revoke_tokens=revoke_tokens)
    )
    await connect(started.connection)
    provider.respond(issue_bob)
    await connect(started.connection, BOB)

    await started.connection.release(GRANT)

    assert list_revoked(revoke_tokens) == ["xoxp-1"]

    await started.connection.release(BOB)

    assert list_revoked(revoke_tokens) == ["xoxp-1", "xoxb-1", "xoxp-2"]


async def test_revokes_only_the_tokens_no_other_human_shares_when_it_refuses_a_partial_consent(
    provider: FakeProvider,
) -> None:
    revoke_tokens = AsyncMock()
    started = setup_team(
        revoke_on_end=True, profile=replace(TEAM_PROFILE, revoke_tokens=revoke_tokens)
    )
    provider.respond(issue_bob)
    await connect(started.connection, BOB)
    provider.respond(
        lambda: issue_team(
            authed_user={"id": "U1", "access_token": "xoxp-1", "scope": "users:read"}
        )
    )

    with pytest.raises(AgentJamError, match="The human didn't grant every scope"):
        await connect(started.connection)

    assert list_revoked(revoke_tokens) == ["xoxp-1"]


async def test_ends_the_grants_of_an_account_or_of_one_person_in_it_without_calling_the_provider(
    provider: FakeProvider,
) -> None:
    provider.respond(issue_team)
    started = setup_team()
    await connect(started.connection)
    provider.respond(issue_bob)
    await connect(started.connection, BOB)

    await started.connection.revoke_account(
        AccountRevocation(id="T1", subject="U2", reason="Bob's tokens were revoked")
    )

    with pytest.raises(ConnectionRevokedError):
        await started.connection.token(BOB)

    assert await started.connection.token(GRANT) == "xoxb-1"

    await started.connection.revoke_account(
        AccountRevocation(id="T1", reason="Uninstalled")
    )
    await started.connection.revoke_account(
        AccountRevocation(id="T9", reason="Unknown")
    )

    assert [
        event for event in started.events if isinstance(event, ConnectionRevoked)
    ] == [
        ConnectionRevoked(
            provider="team",
            principal="bob",
            requesters=["planner"],
            holders=[ConnectionHolder(requester="planner", id="task-9")],
            reason="Bob's tokens were revoked",
            account=Account(id="T1", subject="U2"),
        ),
        ConnectionRevoked(
            provider="team",
            principal=PRINCIPAL,
            requesters=["planner"],
            holders=[ConnectionHolder(requester="planner", id="task-1")],
            reason="Uninstalled",
            account=Account(id="T1", subject="U1"),
        ),
    ]
    assert len(provider.requests) == 2


async def test_readiness_waits_until_every_expected_provider_is_ready() -> None:
    readiness = Readiness()
    readiness.expect(GRANT, ["google", "github"])

    waiting = asyncio.ensure_future(readiness.wait(GRANT, Signal()))
    readiness.settle("google", GRANT)
    readiness.settle("google", SECOND)
    await asyncio.sleep(0)

    assert not waiting.done()

    readiness.settle("github", GRANT)
    await waiting


async def test_readiness_stops_waiting_once_the_signal_aborts() -> None:
    readiness = Readiness()
    signal = Signal()
    readiness.expect(GRANT, ["google"])

    waiting = asyncio.ensure_future(readiness.wait(GRANT, signal))
    await asyncio.sleep(0)
    signal.abort(RuntimeError("Canceled"))

    with pytest.raises(RuntimeError, match="Canceled"):
        await waiting


async def test_readiness_doesnt_wait_for_grants_it_wasnt_told_to_expect() -> None:
    readiness = Readiness()
    readiness.expect(GRANT, [])

    await readiness.wait(GRANT, Signal())

    readiness.expect(GRANT, ["google"])
    readiness.forget(GRANT)
    await readiness.wait(GRANT, Signal())


STATUSPAGE: dict[str, Any] = {
    "provider": "statuspage",
    "title": "Statuspage",
    "auth": HeaderAuth(name="X-Api-Key"),
    "base_url": "https://api.statuspage.io/v1",
    "probe": "/pages",
}


def test_declares_a_custom_providers_spec_descriptions_and_allowed_requests() -> None:
    allow = [AllowedRequest(method="PUT", path="/pages/*/incidents/*")]
    descriptions: dict[SecretAuthField, str] = {
        "apiKey": "An API key of a Statuspage team member"
    }

    connection = secret_connection(**STATUSPAGE, descriptions=descriptions, allow=allow)

    assert connection == SecretConnection(
        provider="statuspage",
        descriptions={"apiKey": "An API key of a Statuspage team member"},
        allow=allow,
        spec=CustomConnectionSpec(
            title="Statuspage",
            auth=HeaderAuth(name="X-Api-Key"),
            base_url="https://api.statuspage.io/v1",
            probe="/pages",
        ),
    )
    assert is_secret_connection(connection)
    assert not is_secret_connection(setup().connection)


def test_sends_an_empty_spec_when_the_provider_takes_every_default() -> None:
    connection = secret_connection(provider="statuspage")

    assert connection.spec == CustomConnectionSpec()
    assert connection.spec.to_wire() == {}


@pytest.mark.parametrize(
    "change",
    [
        {"provider": "Statuspage!"},
        {"provider": "grafana"},
        {"title": ""},
        {"auth": HeaderAuth(name="X Key")},
        {"base_url": "statuspage"},
        {"base_url": "http://api.statuspage.io"},
        {"base_url": "https://api.statuspage.io?v=1"},
        {"probe": "pages"},
        {"probe": "/pages/.."},
        {"descriptions": {"token": ""}},
        {
            "allow": [
                AllowedRequest.model_construct(method=cast(Any, "TRACE"), path="/api")
            ]
        },
        {"allow": [AllowedRequest(method="GET", path="api/search")]},
        {"allow": [AllowedRequest(method="GET", path="/api/search?q=1")]},
        {"allow": [AllowedRequest(method="GET", path="/api/../admin")]},
    ],
    ids=[
        "a provider that isn't a name",
        "a provider with a preset",
        "an empty title",
        "a header that isn't a name",
        "a base URL that isn't a URL",
        "a base URL over plain http",
        "a base URL with a query",
        "a relative probe path",
        "a probe path with a dot segment",
        "a description of a field it lacks",
        "an unknown method",
        "a relative path",
        "a query",
        "a dot segment",
    ],
)
def test_refuses_an_invalid_secret_connection(change: dict[str, Any]) -> None:
    with pytest.raises(AgentJamError):
        secret_connection(**{**STATUSPAGE, **change})


def test_points_a_provider_with_a_preset_to_it() -> None:
    with pytest.raises(
        AgentJamError, match=r"Connect to datadog with datadog_connection\(\)"
    ):
        secret_connection(provider="datadog")


class FakeChannel:
    def __init__(self) -> None:
        self.grants: list[SecretGrant] = []
        self.sent: list[httpx.Request] = []

    async def authorize(self, grant: SecretGrant) -> str | None:
        self.grants.append(grant)

        return "https://agentjam.example/connect/grafana"

    async def release(self, grant: SecretGrant) -> None:
        self.grants.append(grant)

    async def config(self, grant: SecretGrant) -> dict[str, str]:
        return {"baseUrl": "https://grafana.example"}

    async def fetch(self, grant: SecretGrant, request: httpx.Request) -> httpx.Response:
        self.sent.append(request)

        return httpx.Response(200, json={"ok": True})


async def test_reaches_a_secret_credential_only_through_the_relay_channel() -> None:
    channel = FakeChannel()
    connection = grafana_connection()
    source = construct_secret_source(connection, lambda: channel)
    holder = ConnectionHolder(requester="planner", id="task-1")
    expected = SecretGrant(requester="planner", id="task-1", provider="grafana")

    link = await source.authorize(GRANT)
    response = await source.fetch(
        holder, "/api/search", method="POST", json={"query": "up"}
    )
    config = await source.config(holder)
    await source.release(holder)

    assert link == "https://agentjam.example/connect/grafana"
    assert channel.grants == [expected, expected]
    assert response.json() == {"ok": True}
    assert (channel.sent[0].method, str(channel.sent[0].url)) == ("POST", "/api/search")
    assert channel.sent[0].content == b'{"query":"up"}'
    assert config == {"baseUrl": "https://grafana.example"}
    assert (source.scopes, source.revoke_on_end) == ([], True)
    assert is_secret_source(source)
    assert isinstance(source, CredentialSource)
    with pytest.raises(AgentJamError, match="send its requests with connection_fetch"):
        await source.token(holder)
