import base64
from collections.abc import Callable, Mapping
from dataclasses import replace
from typing import Literal, Unpack

import httpx

from agentjam._connections import CredentialSource, OAuthConnection
from agentjam._discord_events import (
    CHANNEL_PROPERTY,
    DIRECT_SCOPE,
    construct_discord_key,
    construct_event_triggers,
    read_config_text,
    read_discord_account,
)
from agentjam._discord_gateway import DISCORD_API
from agentjam._discord_interactions import construct_interaction_trigger
from agentjam._errors import AgentJamError
from agentjam._presets import OAuthPlatform, OAuthPresetOptions, construct_oauth_preset
from agentjam._providers import (
    DEFAULT_TOKEN,
    OAuthClient,
    OAuthEndpoints,
    OAuthProfile,
    ParsedTokens,
    TokenResponse,
    Tokens,
    construct_standard_profile,
    parse_standard_tokens,
    post_form,
)
from agentjam._types import (
    Account,
    JsonSchema,
    OnScheduleActive,
    Trigger,
    TriggerActivation,
    TriggerContext,
    TriggerSchedule,
)

DISCORD_ICON = '<svg viewBox="0 0 24 24"><path fill="#5865F2" d="M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z"/></svg>'

DISCORD_REVOKE = "https://discord.com/api/oauth2/token/revoke"

DISCORD_ENDPOINTS = OAuthEndpoints(
    authorize="https://discord.com/oauth2/authorize",
    token="https://discord.com/api/oauth2/token",
    revoke=DISCORD_REVOKE,
)

INSTALL_SCOPES = ("bot", "identify")
"""The scopes every authorization asks for besides the skill's, so the bot joins a server and names who added it."""

GUILD_INSTALL = "0"


def read_guild(body: TokenResponse) -> Account | None:
    guild = body.get("guild")
    if not isinstance(guild, dict) or not isinstance(guild.get("id"), str):
        return None

    name = guild.get("name")

    return Account(id=guild["id"], name=name if isinstance(name, str) else None)


def parse_discord_tokens(
    body: TokenResponse, previous: Mapping[str, Tokens] | None
) -> ParsedTokens:
    parsed = parse_standard_tokens(body, previous)

    return parsed.model_copy(update={"account": read_guild(body)})


async def fetch_discord_account(tokens: Tokens, named: Account | None) -> Account:
    if named is None:
        raise AgentJamError(
            "Discord's token response names no server, so the bot wasn't added to one"
        )

    async with httpx.AsyncClient() as client:
        response = await client.get(
            f"{DISCORD_API}/users/@me",
            headers={"authorization": f"Bearer {tokens.access_token}"},
        )

    if not response.is_success:
        raise AgentJamError(
            f"Discord refused to name the connected user (status {response.status_code})"
        )

    return named.model_copy(update={"subject": response.json()["id"]})


async def revoke_discord_grant(tokens: Tokens, client: OAuthClient) -> None:
    credentials = base64.b64encode(
        f"{client.client_id}:{client.client_secret}".encode()
    ).decode()
    response = await post_form(
        DISCORD_REVOKE,
        {"token": tokens.refresh_token or tokens.access_token},
        {"authorization": f"Basic {credentials}"},
    )

    if not response.is_success:
        raise AgentJamError(
            f"Discord refused to revoke the grant (status {response.status_code})"
        )


def construct_install_params(
    permissions: str,
) -> Callable[[dict[str, list[str]]], dict[str, str]]:
    def construct_params(scopes: dict[str, list[str]]) -> dict[str, str]:
        requested = dict.fromkeys([*INSTALL_SCOPES, *scopes.get(DEFAULT_TOKEN, [])])

        return {
            "scope": " ".join(requested),
            "permissions": permissions,
            "integration_type": GUILD_INSTALL,
        }

    return construct_params


def construct_discord_profile(permissions: str = "0") -> OAuthProfile:
    """Builds the profile of Discord's bot authorization flow, which adds the bot to the server the human picks.

    Every authorization also asks for `identify`, so the account is the server, with the human who added the bot as its
    `subject`.

    Args:
        permissions: The bot's permissions in the server, as Discord's permission bitfield.

    Returns:
        The profile.
    """
    return replace(
        construct_standard_profile(DISCORD_ENDPOINTS),
        pkce=False,
        construct_authorize_params=construct_install_params(permissions),
        parse_tokens=parse_discord_tokens,
        fetch_account=fetch_discord_account,
        revoke_tokens=revoke_discord_grant,
    )


discord_profile = construct_discord_profile()
"""How to run Discord's bot authorization flow for a bot without permissions of its own, which roles can grant later."""


def discord_connection(
    *,
    permissions: str = "0",
    scopes: list[str] | None = None,
    **options: Unpack[OAuthPresetOptions],
) -> OAuthConnection:
    """Connects a skill to the Discord server a human adds the bot to, naming the human as the account's `subject`.

    The bot acts with its own bot token, while `credentials()` returns the human's token for the user `scopes`. The
    client settings left out are read from `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET` and `DISCORD_REDIRECT_URI`.

    Args:
        permissions: The bot's permissions in the server, as Discord's permission bitfield, such as `"2048"` to send messages.
        scopes: The user scopes to request besides `bot` and `identify`, such as `guilds`.
        **options: The client settings that override the environment's.

    Returns:
        A connection to list in a skill's `connections`.

    Raises:
        AgentJamError: If a client setting is neither passed nor set in the environment.
    """
    platform = OAuthPlatform(
        provider="discord",
        profile=construct_discord_profile(permissions),
        prefix="DISCORD",
        label="Discord",
        icon=DISCORD_ICON,
    )

    return construct_oauth_preset(platform, scopes or [], options)


CHANNEL_CONFIG: JsonSchema = {
    "type": "object",
    "properties": {"channel": CHANNEL_PROPERTY},
}


def watch_channel(
    kind: Literal["message", "mention"], connection: CredentialSource
) -> OnScheduleActive:
    async def activate(
        schedule: TriggerSchedule, context: TriggerContext
    ) -> TriggerActivation:
        account = await read_discord_account(context, connection)
        channel = read_config_text(schedule, "channel")

        return TriggerActivation(
            event_keys=[construct_discord_key(account.id, kind, channel)]
        )

    return activate


def watch_direct_messages(connection: CredentialSource) -> OnScheduleActive:
    async def activate(
        _: TriggerSchedule, context: TriggerContext
    ) -> TriggerActivation:
        account = await read_discord_account(context, connection)
        if account.subject is None:
            raise AgentJamError(
                "The schedule's Discord server names no human, so it can't watch their direct messages"
            )

        return TriggerActivation(
            event_keys=[
                construct_discord_key(DIRECT_SCOPE, "directMessage", account.subject)
            ]
        )

    return activate


def discord_triggers(connection: CredentialSource) -> dict[str, Trigger]:
    """Triggers that run a schedule on what `connect_discord_gateway()` dispatches, for a skill whose connections include `connection`.

    They cover messages, slash commands, components and modals, and one trigger per Gateway event type such as
    `message_reaction_add`. Every schedule watching one gets its own run, with a `DiscordMessageData`,
    `DiscordCommandData`, `DiscordComponentData` or `DiscordEventData` as `task.event.data`.

    Args:
        connection: The skill's Discord connection.

    Returns:
        The triggers, for a skill's `triggers`.
    """
    return {
        **construct_event_triggers(connection),
        "message": Trigger(
            description="A message is posted in a channel the bot can read, or in one channel when `channel` is set",
            config=CHANNEL_CONFIG,
            on_schedule_active=watch_channel("message", connection),
        ),
        "mention": Trigger(
            description="Someone mentions the bot in a channel it can read, or in one channel when `channel` is set",
            config=CHANNEL_CONFIG,
            on_schedule_active=watch_channel("mention", connection),
        ),
        "directMessage": Trigger(
            description="The human who added the bot to the server sends it a direct message",
            config={"type": "object", "properties": {}},
            on_schedule_active=watch_direct_messages(connection),
        ),
        "command": construct_interaction_trigger(
            "command",
            "Someone runs the slash command `name` in the server, or the human who added the bot runs it in a direct message",
            connection,
        ),
        "component": construct_interaction_trigger(
            "component",
            "Someone clicks the button or picks from the select menu `customId` in the server, or the human who added the bot does in a direct message",
            connection,
        ),
        "modal": construct_interaction_trigger(
            "modal",
            "Someone submits the modal `customId` in the server, or the human who added the bot does in a direct message",
            connection,
        ),
    }
