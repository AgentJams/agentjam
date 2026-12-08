import base64
from collections.abc import Callable, Iterator
from typing import Any
from urllib.parse import parse_qsl

import httpx
import pytest
import respx

from agentjam._connections import (
    ConnectionGrant,
    OAuthConnection,
)
from agentjam._discord import construct_discord_profile
from agentjam._errors import AgentJamError, ConnectionRevokedError
from agentjam._providers import AccountRevocation, OAuthClient, Tokens
from agentjam._types import Account, JsonObject, TriggerActivation
from agentjam._utils import resolve_value
from agentjam.discord import discord_connection, discord_triggers
from tests.bound_grants import BoundGrants
from tests.sources import AccountSource
from tests.webhooks import FakeContext, construct_schedule

TOKEN_URL = "https://discord.com/api/oauth2/token"

REVOKE_URL = "https://discord.com/api/oauth2/token/revoke"

USER_URL = "https://discord.com/api/v10/users/@me"

SERVER_ACCOUNT = AccountSource(
    "discord", ["identify"], Account(id="G1", subject="U1"), "discord-1"
)

GRANT = ConnectionGrant(requester="alice", id="t1", principal="alice@acme.com")


def issue(**overrides: Any) -> httpx.Response:
    body = {
        "token_type": "Bearer",
        "access_token": "discord-1",
        "refresh_token": "refresh-1",
        "expires_in": 604_800,
        "scope": "identify bot guilds",
        "guild": {"id": "G1", "name": "Acme"},
    }

    return httpx.Response(200, json=body | overrides)


class FakeDiscord:
    """Answers the user and revocation endpoints, and every token request with `issue`, recording each request."""

    def __init__(self) -> None:
        self.requests: list[httpx.Request] = []
        self.issue: Callable[[], httpx.Response] = issue
        self.revoked = httpx.Response(200)

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        url = str(request.url)

        if url == USER_URL:
            return httpx.Response(200, json={"id": "U1", "username": "alice"})
        if url == REVOKE_URL:
            return self.revoked

        return self.issue()


@pytest.fixture
def discord() -> Iterator[FakeDiscord]:
    fake = FakeDiscord()

    with respx.mock(assert_all_called=False) as router:
        router.route().mock(side_effect=fake.handle)
        yield fake


def setup(**options: Any) -> OAuthConnection:
    defaults: dict[str, Any] = {
        "permissions": "2048",
        "client_id": "client-id",
        "client_secret": "client-secret",
        "redirect_uri": "https://helper.example/oauth/discord",
    }

    return bind_grants(discord_connection(**(defaults | options)))


def bind_grants(connection: OAuthConnection) -> OAuthConnection:
    return BoundGrants(principal=GRANT.principal).bind(connection)


async def authorize(connection: OAuthConnection) -> httpx.URL:
    url = await connection.authorize(GRANT)
    assert url is not None, "Expected an authorization URL"

    return httpx.URL(url)


async def connect(connection: OAuthConnection) -> None:
    state = (await authorize(connection)).params["state"]
    await connection.callback(
        f"/oauth/discord?code=code-1&state={state}&guild_id=G1&permissions=2048"
    )


async def test_asks_to_add_the_bot_with_its_permissions_and_identify_the_human_without_pkce() -> (
    None
):
    url = await authorize(setup(scopes=["guilds"]))

    assert f"{url.scheme}://{url.host}{url.path}" == (
        "https://discord.com/oauth2/authorize"
    )
    assert (
        url.params["scope"],
        url.params["permissions"],
        url.params["integration_type"],
    ) == ("bot identify guilds", "2048", "0")
    assert "code_challenge" not in url.params


async def test_asks_for_a_bot_without_permissions_or_user_scopes_by_default(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("DISCORD_CLIENT_ID", "env-id")
    monkeypatch.setenv("DISCORD_CLIENT_SECRET", "env-secret")
    monkeypatch.setenv("DISCORD_REDIRECT_URI", "https://env.example/callback")

    url = await authorize(bind_grants(discord_connection()))

    assert (url.params["scope"], url.params["permissions"]) == ("bot identify", "0")


async def test_reads_the_server_as_the_account_with_the_human_who_added_the_bot_as_its_subject(
    discord: FakeDiscord,
) -> None:
    connection = setup()

    await connect(connection)

    assert await connection.account(GRANT) == Account(
        id="G1", name="Acme", subject="U1"
    )
    assert await connection.token(GRANT) == "discord-1"
    assert str(discord.requests[0].url) == TOKEN_URL
    assert discord.requests[1].headers["authorization"] == "Bearer discord-1"


async def test_refuses_a_consent_that_added_the_bot_to_no_server(
    discord: FakeDiscord,
) -> None:
    discord.issue = lambda: issue(guild=None)

    with pytest.raises(AgentJamError, match="names no server"):
        await connect(setup())


async def test_revokes_the_grant_with_the_clients_basic_credentials(
    discord: FakeDiscord,
) -> None:
    connection = setup()
    await connect(connection)

    await connection.revoke(GRANT.principal)

    request = discord.requests[2]
    credentials = base64.b64encode(b"client-id:client-secret").decode()
    assert str(request.url) == REVOKE_URL
    assert request.headers["authorization"] == f"Basic {credentials}"
    assert dict(parse_qsl(request.content.decode())) == {"token": "refresh-1"}
    with pytest.raises(ConnectionRevokedError):
        await connection.token(GRANT)


async def test_raises_when_discord_refuses_a_revocation(discord: FakeDiscord) -> None:
    discord.revoked = httpx.Response(401)
    client = OAuthClient(client_id="client-id", client_secret="client-secret")

    with pytest.raises(
        AgentJamError, match=r"Discord refused to revoke the grant \(status 401\)"
    ):
        await construct_discord_profile().revoke_tokens(
            Tokens(access_token="discord-1", refresh_token="refresh-1"), client
        )


async def test_ends_every_grant_of_a_server_the_bot_was_removed_from(
    discord: FakeDiscord,
) -> None:
    connection = setup()
    await connect(connection)

    await connection.revoke_account(AccountRevocation(id="G1", reason="Removed"))

    with pytest.raises(ConnectionRevokedError):
        await connection.token(GRANT)


@pytest.mark.parametrize(
    ("name", "config", "event_keys"),
    [
        ("message", {"channel": "C9"}, ["discord:G1:message:C9"]),
        ("message", {}, ["discord:G1:message"]),
        ("mention", {"channel": "C9"}, ["discord:G1:mention:C9"]),
        ("mention", {}, ["discord:G1:mention"]),
        ("directMessage", {}, ["discord:@me:directMessage:U1"]),
        (
            "command",
            {"name": "standup"},
            ["discord:G1:command:standup", "discord:@me:command:standup:U1"],
        ),
        (
            "component",
            {"customId": "approve"},
            ["discord:G1:component:approve", "discord:@me:component:approve:U1"],
        ),
        (
            "modal",
            {"customId": "feedback"},
            ["discord:G1:modal:feedback", "discord:@me:modal:feedback:U1"],
        ),
        (
            "message_reaction_add",
            {"channel": "C9"},
            ["discord:G1:message_reaction_add:C9"],
        ),
        ("message_reaction_add", {}, ["discord:G1:message_reaction_add"]),
        ("guild_member_add", {}, ["discord:G1:guild_member_add"]),
    ],
)
async def test_subscribes_a_discord_schedule_to_its_keys(
    name: str, config: JsonObject, event_keys: list[str]
) -> None:
    context = FakeContext(Account(id="G1", subject="U1"))

    activation = await resolve_value(
        discord_triggers(SERVER_ACCOUNT)[name].on_schedule_active(
            construct_schedule(config), context
        )
    )

    assert activation == TriggerActivation(event_keys=event_keys)


async def test_subscribes_a_command_of_a_server_naming_no_human_to_the_server_only() -> (
    None
):
    activation = await resolve_value(
        discord_triggers(SERVER_ACCOUNT)["command"].on_schedule_active(
            construct_schedule({"name": "standup"}), FakeContext(Account(id="G1"))
        )
    )

    assert activation == TriggerActivation(event_keys=["discord:G1:command:standup"])


@pytest.mark.parametrize(
    ("name", "account", "message"),
    [
        ("message", None, "has no Discord server connected"),
        ("directMessage", Account(id="G1"), "names no human"),
        ("command", Account(id="G1", subject="U1"), "names no slash command"),
        ("component", Account(id="G1"), "names no component, so set `customId`"),
        ("message_reaction_add", None, "has no Discord server connected"),
    ],
)
async def test_refuses_a_discord_schedule_missing_what_it_watches(
    name: str, account: Account | None, message: str
) -> None:
    with pytest.raises(AgentJamError, match=message):
        await resolve_value(
            discord_triggers(SERVER_ACCOUNT)[name].on_schedule_active(
                construct_schedule({}), FakeContext(account)
            )
        )
