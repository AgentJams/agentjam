import importlib
from collections.abc import Iterator
from typing import Any, TypeVar

import httpx
import pytest
import respx

from agentjam import ListedAccount
from agentjam._connections import (
    AuthorizeRequest,
    ConnectionGrant,
    OAuthConnection,
    find_choosable,
)
from agentjam._errors import AccessRequiredError, AgentJamError
from agentjam._oauth_callbacks import receive_oauth_callback
from agentjam._types import Account
from agentjam.atlassian import atlassian_connection
from agentjam.discord import discord_connection
from agentjam.github import github_app_connection, github_connection
from agentjam.google import google_connection
from agentjam.microsoft import microsoft_connection
from agentjam.pagerduty import pagerduty_connection
from agentjam.sentry import sentry_connection
from agentjam.slack import slack_connection
from tests.bound_grants import BoundGrants
from tests.helpers import construct_id_token

CLIENT: dict[str, Any] = {
    "client_id": "client-id",
    "client_secret": "client-secret",
    "redirect_uri": "https://executor.example/oauth/callback",
}

GRANT = ConnectionGrant(requester="planner", id="task-1", principal="alice")

TOKENS = {
    "ok": True,
    "access_token": "token-1",
    "scope": "read",
    "id": "1234",
    "team": {"id": "T1"},
    "guild": {"id": "G1"},
    "id_token": construct_id_token({"sub": "1234", "tid": "tenant-1", "oid": "user-1"}),
}

MAIL_SCOPE = "Mail.ReadWrite"

Connection = TypeVar("Connection", bound=OAuthConnection)


def bind_grants(connection: Connection) -> Connection:
    """Keeps `connection`'s grants in memory, as the relay of an agent that declares it would."""
    return BoundGrants(principal=GRANT.principal).bind(connection)


WORK = Account(id="tenant-1.user-1", name="alice@contoso.com")


@pytest.fixture
def requests() -> Iterator[list[httpx.Request]]:
    seen: list[httpx.Request] = []

    def answer(request: httpx.Request) -> httpx.Response:
        seen.append(request)

        return httpx.Response(200, json=TOKENS)

    with respx.mock(assert_all_called=False) as router:
        router.route().mock(side_effect=answer)
        yield seen


async def read_authorize_url(connection: OAuthConnection) -> httpx.URL:
    url = await connection.authorize(GRANT)
    assert url is not None, "Expected an authorization URL"

    return httpx.URL(url)


async def connect(connection: OAuthConnection) -> None:
    """Connects `connection` through its consent page, which the test's provider answers."""
    url = await read_authorize_url(connection)
    await connection.callback(
        f"/oauth/callback?code=code-1&state={url.params['state']}"
    )


@pytest.mark.parametrize(
    ("provider", "label", "logo", "connection", "authorize", "token"),
    [
        (
            "google",
            "Google",
            '<path fill="#4285F4"',
            bind_grants(google_connection(scopes=["read"], **CLIENT)),
            "https://accounts.google.com/o/oauth2/v2/auth",
            "https://oauth2.googleapis.com/token",
        ),
        (
            "microsoft",
            "Microsoft",
            '<path fill="#F25022"',
            bind_grants(microsoft_connection(scopes=["read"], **CLIENT)),
            "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
            "https://login.microsoftonline.com/common/oauth2/v2.0/token",
        ),
        (
            "github",
            "GitHub",
            '<path fill="currentColor" d="M12 .297',
            bind_grants(github_connection(scopes=["read"], **CLIENT)),
            "https://github.com/login/oauth/authorize",
            "https://github.com/login/oauth/access_token",
        ),
        (
            "github-app",
            "GitHub",
            '<path fill="currentColor" d="M12 .297',
            bind_grants(github_app_connection(slug="triager", **CLIENT)),
            "https://github.com/apps/triager/installations/new",
            "https://github.com/login/oauth/access_token",
        ),
        (
            "slack",
            "Slack",
            '<path fill="#E01E5A"',
            bind_grants(slack_connection(scopes={"bot": ["read"]}, **CLIENT)),
            "https://slack.com/oauth/v2/authorize",
            "https://slack.com/api/oauth.v2.access",
        ),
        (
            "sentry",
            "Sentry",
            '<path fill="currentColor" d="M13.91 2.505',
            bind_grants(sentry_connection(scopes=["read"], **CLIENT)),
            "https://sentry.io/oauth/authorize/",
            "https://sentry.io/oauth/token/",
        ),
        (
            "discord",
            "Discord",
            '<path fill="#5865F2"',
            bind_grants(discord_connection(**CLIENT)),
            "https://discord.com/oauth2/authorize",
            "https://discord.com/api/oauth2/token",
        ),
        (
            "pagerduty",
            "PagerDuty",
            '<path fill="#06AC38"',
            bind_grants(pagerduty_connection(scopes=["read"], **CLIENT)),
            "https://identity.pagerduty.com/oauth/authorize",
            "https://identity.pagerduty.com/oauth/token",
        ),
        (
            "atlassian",
            "Atlassian",
            '<path fill="#0052CC"',
            bind_grants(atlassian_connection(scopes=["read"], **CLIENT)),
            "https://auth.atlassian.com/authorize",
            "https://auth.atlassian.com/oauth/token",
        ),
    ],
    ids=[
        "google",
        "microsoft",
        "github",
        "github-app",
        "slack",
        "sentry",
        "discord",
        "pagerduty",
        "atlassian",
    ],
)
async def test_runs_each_platforms_flow_through_its_endpoints_naming_it_beside_its_logo(
    requests: list[httpx.Request],
    provider: str,
    label: str,
    logo: str,
    connection: OAuthConnection,
    authorize: str,
    token: str,
) -> None:
    url = await read_authorize_url(connection)
    page = await receive_oauth_callback(
        [connection], f"/oauth/callback?code=code-1&state={url.params['state']}"
    )
    choosable = find_choosable(connection)

    assert f"Your {label} account is connected" in (page.body or "")
    assert choosable is not None
    assert choosable.label == label
    assert logo in (choosable.icon or "")
    assert connection.provider == provider
    assert f"{url.scheme}://{url.host}{url.path}" == authorize
    assert str(requests[0].url) == token
    assert await connection.token(GRANT) == "token-1"


async def test_asks_pagerduty_for_the_skills_scopes_with_pkce() -> None:
    url = await read_authorize_url(
        bind_grants(pagerduty_connection(scopes=["incidents.read"], **CLIENT))
    )

    assert url.params["scope"] == "incidents.read"
    assert url.params["code_challenge_method"] == "S256"


async def test_asks_atlassian_for_consent_to_its_api_without_pkce() -> None:
    url = await read_authorize_url(
        bind_grants(
            atlassian_connection(
                scopes=["read:jira-work", "offline_access"],
                **CLIENT,
            )
        )
    )

    assert url.params["audience"] == "api.atlassian.com"
    assert url.params["prompt"] == "consent"
    assert url.params["scope"] == "read:jira-work offline_access"
    assert "code_challenge" not in url.params


class TestMicrosoft:
    @pytest.fixture
    def requests(self) -> Iterator[list[httpx.Request]]:
        seen: list[httpx.Request] = []
        identity = construct_id_token(
            {"tid": "tenant-1", "oid": "user-1", "preferred_username": WORK.name or ""}
        )

        def answer(request: httpx.Request) -> httpx.Response:
            seen.append(request)

            return httpx.Response(
                200,
                json={
                    "access_token": "graph-token",
                    "refresh_token": "refresh-1",
                    "expires_in": 3600,
                    "scope": f"https://graph.microsoft.com/{MAIL_SCOPE} https://graph.microsoft.com/User.Read",
                    "id_token": identity,
                },
            )

        with respx.mock(assert_all_called=False) as router:
            router.route().mock(side_effect=answer)
            yield seen

    @staticmethod
    def setup(tenant: str = "common") -> OAuthConnection:
        return bind_grants(
            microsoft_connection(scopes=[MAIL_SCOPE], tenant=tenant, **CLIENT)
        )

    async def test_asks_for_a_refresh_token_and_the_humans_identity_besides_the_skills_scopes_with_pkce(
        self,
    ) -> None:
        url = await read_authorize_url(self.setup())

        assert url.params["scope"] == "mail.readwrite openid email offline_access"
        assert url.params["code_challenge_method"] == "S256"

    async def test_signs_the_human_in_through_the_tenant_it_is_given(self) -> None:
        url = await read_authorize_url(self.setup("organizations"))

        assert url.path == "/organizations/oauth2/v2.0/authorize"

    async def test_names_the_account_by_its_directory_and_object_id_and_its_sign_in_address(
        self, requests: list[httpx.Request]
    ) -> None:
        connection = self.setup()

        await connect(connection)

        assert await connection.account(GRANT) == WORK
        assert await connection.token(GRANT) == "graph-token"

    async def test_counts_a_scope_microsoft_grants_under_its_full_graph_name_without_listing_the_openid_scopes_as_granted(
        self, requests: list[httpx.Request]
    ) -> None:
        connection = self.setup()

        await connect(connection)

        assert await connection.accounts(GRANT) == [
            ListedAccount(account=WORK, covers=True)
        ]

    async def test_lets_the_human_pick_the_account_a_link_for_a_particular_one_connects(
        self, requests: list[httpx.Request]
    ) -> None:
        connection = self.setup()
        await connect(connection)

        url = await connection.authorize(
            GRANT.model_copy(update={"id": "task-2"}),
            AuthorizeRequest(account="bob@contoso.com"),
        )
        params = httpx.URL(url or "").params

        assert params["prompt"] == "select_account"
        assert params["login_hint"] == "bob@contoso.com"

    async def test_counts_a_scope_requested_in_another_case_or_by_its_full_graph_name_as_granted(
        self, requests: list[httpx.Request]
    ) -> None:
        connection = bind_grants(
            microsoft_connection(
                scopes=["mail.readwrite", "https://graph.microsoft.com/USER.READ"],
                **CLIENT,
            )
        )

        await connect(connection)

        assert connection.scopes == {"default": ["mail.readwrite", "user.read"]}
        assert await connection.accounts(GRANT) == [
            ListedAccount(account=WORK, covers=True)
        ]

    async def test_counts_a_scope_a_wider_granted_one_implies_as_granted(
        self, requests: list[httpx.Request]
    ) -> None:
        connection = bind_grants(
            microsoft_connection(scopes=["Mail.Read", "User.Read"], **CLIENT)
        )

        await connect(connection)

        assert await connection.accounts(GRANT) == [
            ListedAccount(account=WORK, covers=True)
        ]

    async def test_asks_the_human_to_connect_again_once_microsoft_needs_them_to_sign_in_again(
        self,
    ) -> None:
        issued = {
            "access_token": "graph-token",
            "refresh_token": "refresh-1",
            "expires_in": 0,
            "scope": MAIL_SCOPE,
            "id_token": construct_id_token({"tid": "tenant-1", "oid": "user-1"}),
        }
        connection = self.setup()

        with respx.mock(assert_all_called=False) as router:
            router.route().mock(
                side_effect=[
                    httpx.Response(200, json=issued),
                    httpx.Response(400, json={"error": "interaction_required"}),
                ]
            )
            await connect(connection)

            with pytest.raises(AccessRequiredError):
                await connection.token(GRANT)

    def test_refuses_a_default_scope_whose_grant_it_cant_check(self) -> None:
        with pytest.raises(AgentJamError, match=r"\.default scope"):
            bind_grants(
                microsoft_connection(
                    scopes=["https://graph.microsoft.com/.default"], **CLIENT
                )
            )

    async def test_forgets_a_revoked_grant_without_asking_microsoft_which_has_no_revocation_endpoint(
        self, requests: list[httpx.Request]
    ) -> None:
        connection = self.setup()
        await connect(connection)

        await connection.revoke(GRANT.principal)

        assert len(requests) == 1
        assert await connection.accounts(GRANT) == []


async def test_requests_only_the_slack_tokens_given_scopes() -> None:
    connection = bind_grants(
        slack_connection(scopes={"user": ["search:read"]}, **CLIENT)
    )

    url = await read_authorize_url(connection)

    assert (url.params["scope"], url.params["user_scope"]) == ("", "search:read")


async def test_reads_the_client_settings_left_out_from_the_platforms_environment(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("GITHUB_APP_CLIENT_ID", "env-id")
    monkeypatch.setenv("GITHUB_APP_CLIENT_SECRET", "env-secret")
    monkeypatch.setenv("GITHUB_APP_REDIRECT_URI", "https://env.example/callback")

    connection = bind_grants(github_app_connection(slug="triager"))
    url = await read_authorize_url(connection)

    assert url.params["client_id"] == "env-id"
    assert url.params["redirect_uri"] == "https://env.example/callback"


async def test_prefers_the_settings_passed_over_the_environment(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("GOOGLE_CLIENT_ID", "env-id")
    monkeypatch.setenv("GOOGLE_CLIENT_SECRET", "env-secret")
    monkeypatch.setenv("GOOGLE_REDIRECT_URI", "https://env.example/callback")

    connection = bind_grants(google_connection(scopes=["read"], client_id="client-id"))
    url = await read_authorize_url(connection)

    assert url.params["client_id"] == "client-id"
    assert url.params["redirect_uri"] == "https://env.example/callback"


def test_needs_each_client_setting_passed_or_set_in_the_environment(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("SENTRY_CLIENT_ID", "env-id")
    monkeypatch.delenv("SENTRY_CLIENT_SECRET", raising=False)

    with pytest.raises(
        AgentJamError,
        match="The sentry connection needs a client_secret option or the SENTRY_CLIENT_SECRET environment variable",
    ):
        bind_grants(
            sentry_connection(
                scopes=[],
                redirect_uri=CLIENT["redirect_uri"],
            )
        )


@pytest.mark.parametrize(
    "name",
    [
        "atlassian",
        "datadog",
        "discord",
        "github",
        "google",
        "grafana",
        "microsoft",
        "oauth",
        "pagerduty",
        "posthog",
        "sentry",
        "slack",
        "splunk",
    ],
)
def test_exports_every_name_a_platform_module_lists(name: str) -> None:
    module = importlib.import_module(f"agentjam.{name}")

    assert module.__all__
    for export in module.__all__:
        assert hasattr(module, export), f"agentjam.{name} lists a missing {export}"
