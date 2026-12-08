import hashlib
import hmac
import json
import math
import time
from collections.abc import Callable, Mapping
from dataclasses import replace
from typing import Any, Literal, TypeAlias, TypedDict, Unpack, assert_never

import httpx

from agentjam._connections import CredentialSource, OAuthConnection
from agentjam._errors import AgentJamError
from agentjam._events import (
    EventSource,
    ReportedEvent,
    RevokedAccount,
    SourceDelivery,
    SourceEvent,
    SourceRequest,
    SourceResponse,
    read_source_request,
)
from agentjam._presets import OAuthPlatform, OAuthPresetOptions, construct_oauth_preset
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
from agentjam._slack_events import (
    CHANNEL_CONFIG,
    SlackEvent,
    construct_event_triggers,
    construct_slack_key,
    is_own_message,
    read_object,
    read_request_account,
    read_schedule_channel,
    read_slack_account,
    read_typed_event,
)
from agentjam._slack_interactions import (
    construct_interaction_triggers,
    read_interactions,
)
from agentjam._types import (
    Account,
    JsonObject,
    OnScheduleActive,
    Trigger,
    TriggerActivation,
    TriggerContext,
    TriggerEvent,
    TriggerSchedule,
)

SlackEventMap: TypeAlias = Callable[[SlackEvent, str], list[str]]
"""Assigns event keys to a Slack event type `slack_triggers` doesn't watch, given the id of the account that installed the app."""

SlackKind = Literal["message", "mention", "directMessage"]

SLACK_REVOKE = "https://slack.com/api/auth.revoke"

SLACK_ENDPOINTS = OAuthEndpoints(
    authorize="https://slack.com/oauth/v2/authorize",
    token="https://slack.com/api/oauth.v2.access",
    revoke=SLACK_REVOKE,
)

SIGNATURE_MAX_AGE = 5 * 60

IGNORED_SUBTYPES = frozenset({"message_changed", "message_deleted"})


def read_text(body: Mapping[str, Any], key: str) -> str | None:
    value = body.get(key)

    return value if isinstance(value, str) else None


def split_scopes(scope: str | None) -> list[str]:
    return [granted for granted in (scope or "").split(",") if granted]


def parse_slack_account(body: TokenResponse) -> Account | None:
    team = read_object(body.get("team"))
    enterprise = read_object(body.get("enterprise"))
    enterprise_id = read_text(enterprise, "id")
    id = read_text(team, "id")
    if id is None or body.get("is_enterprise_install") is True:
        id = enterprise_id

    if id is None:
        return None

    name = read_text(team, "name")
    bot_user_id = read_text(body, "bot_user_id")
    app_id = read_text(body, "app_id")
    details = {"botUserId": bot_user_id, "appId": app_id}

    return Account(
        id=id,
        subject=read_text(read_object(body.get("authed_user")), "id"),
        name=name if name is not None else read_text(enterprise, "name"),
        details={field: value for field, value in details.items() if value is not None},
    )


# WARNING: refreshing a user token answers with it at the top level, where a code exchange puts the bot token.
def parse_slack_tokens(
    body: TokenResponse, previous: Mapping[str, Tokens] | None
) -> ParsedTokens:
    earlier = previous or {}
    if body.get("token_type") == "user":
        return ParsedTokens(
            tokens={"user": parse_standard_token(body, earlier.get("user"))},
            scopes={"user": split_scopes(read_text(body, "scope"))},
        )

    user = read_object(body.get("authed_user"))
    tokens: dict[str, Tokens] = {}
    scopes: dict[str, list[str]] = {}
    if read_text(body, "access_token") is not None:
        tokens["bot"] = parse_standard_token(body, earlier.get("bot"))
        scopes["bot"] = split_scopes(read_text(body, "scope"))

    if read_text(user, "access_token") is not None:
        tokens["user"] = parse_standard_token(user, earlier.get("user"))
        scopes["user"] = split_scopes(read_text(user, "scope"))

    if not tokens:
        raise AgentJamError("Slack's token response has no bot or user token")

    return ParsedTokens(tokens=tokens, scopes=scopes, account=parse_slack_account(body))


def construct_slack_authorize_params(scopes: dict[str, list[str]]) -> dict[str, str]:
    params = {"scope": ",".join(scopes.get("bot", []))}
    if user := scopes.get("user"):
        params["user_scope"] = ",".join(user)

    return params


def read_slack_error(
    response: httpx.Response, body: TokenResponse
) -> TokenError | None:
    if body.get("ok") is False:
        return TokenError(code=str(body.get("error")))

    return (
        None
        if response.is_success
        else TokenError(code=f"status {response.status_code}")
    )


async def revoke_slack_token(tokens: Tokens, _: OAuthClient) -> None:
    async with httpx.AsyncClient() as client:
        response = await client.post(
            SLACK_REVOKE, headers={"authorization": f"Bearer {tokens.access_token}"}
        )

    body = read_object(response.json())
    if body.get("ok") is not True:
        error = read_text(body, "error")
        reason = error if error is not None else f"status {response.status_code}"

        raise AgentJamError(f"Slack refused to revoke the token: {reason}")


slack_profile = replace(
    construct_standard_profile(SLACK_ENDPOINTS),
    pkce=False,
    default_token="bot",
    shared_tokens=["bot"],
    lost_grant_errors=["invalid_refresh_token", "token_revoked"],
    construct_authorize_params=construct_slack_authorize_params,
    parse_tokens=parse_slack_tokens,
    read_error=read_slack_error,
    revoke_tokens=revoke_slack_token,
)
"""How to run Slack's OAuth v2 flow, which `slack_connection()` uses.

It requests the `bot` token's scopes as `scope` and the `user` token's as `user_scope`, and reads the workspace as the
account, with the human who installed the app as its `subject`. Everyone who connects the same workspace shares the bot token.
"""

SLACK_ICON = '<svg viewBox="0 0 127 127"><path fill="#E01E5A" d="M27.2 80c0 7.3-5.9 13.2-13.2 13.2C6.7 93.2.8 87.3.8 80c0-7.3 5.9-13.2 13.2-13.2h13.2V80zm6.6 0c0-7.3 5.9-13.2 13.2-13.2 7.3 0 13.2 5.9 13.2 13.2v33c0 7.3-5.9 13.2-13.2 13.2-7.3 0-13.2-5.9-13.2-13.2V80z"/><path fill="#36C5F0" d="M47 27c-7.3 0-13.2-5.9-13.2-13.2C33.8 6.5 39.7.6 47 .6c7.3 0 13.2 5.9 13.2 13.2V27H47zm0 6.7c7.3 0 13.2 5.9 13.2 13.2 0 7.3-5.9 13.2-13.2 13.2H13.9C6.6 60.1.7 54.2.7 46.9c0-7.3 5.9-13.2 13.2-13.2H47z"/><path fill="#2EB67D" d="M99.9 46.9c0-7.3 5.9-13.2 13.2-13.2 7.3 0 13.2 5.9 13.2 13.2 0 7.3-5.9 13.2-13.2 13.2H99.9V46.9zm-6.6 0c0 7.3-5.9 13.2-13.2 13.2-7.3 0-13.2-5.9-13.2-13.2V13.8C66.9 6.5 72.8.6 80.1.6c7.3 0 13.2 5.9 13.2 13.2v33.1z"/><path fill="#ECB22E" d="M80.1 99.8c7.3 0 13.2 5.9 13.2 13.2 0 7.3-5.9 13.2-13.2 13.2-7.3 0-13.2-5.9-13.2-13.2V99.8h13.2zm0-6.6c-7.3 0-13.2-5.9-13.2-13.2 0-7.3 5.9-13.2 13.2-13.2h33.1c7.3 0 13.2 5.9 13.2 13.2 0 7.3-5.9 13.2-13.2 13.2H80.1z"/></svg>'

SLACK = OAuthPlatform(
    provider="slack",
    profile=slack_profile,
    prefix="SLACK",
    label="Slack",
    icon=SLACK_ICON,
)


class SlackScopes(TypedDict, total=False):
    """The scopes `slack_connection()` requests for each token."""

    bot: list[str]
    """The scopes of the bot token everyone who connects the workspace shares."""
    user: list[str]
    """The scopes of each human's own user token."""


def slack_connection(
    *, scopes: SlackScopes, **options: Unpack[OAuthPresetOptions]
) -> OAuthConnection:
    """Connects a skill to the Slack workspace a human installs the app in, with a shared `bot` token and each human's `user` token.

    The client settings left out are read from `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET` and `SLACK_REDIRECT_URI`.

    Args:
        scopes: The scopes to request for each token, such as `{"bot": ["chat:write"]}`.
        **options: The client settings that override the environment's.

    Returns:
        A connection to list in a skill's `connections`.

    Raises:
        AgentJamError: If a client setting is neither passed nor set in the environment.
    """
    requested = {"bot": scopes.get("bot", []), "user": scopes.get("user", [])}

    return construct_oauth_preset(SLACK, requested, options)


def is_signed(secret: str, headers: httpx.Headers, body: str) -> bool:
    timestamp = headers.get("x-slack-request-timestamp", "")
    try:
        age = abs(time.time() - float(timestamp))
    except ValueError:
        return False

    if not math.isfinite(age) or age > SIGNATURE_MAX_AGE:
        return False

    digest = hmac.new(
        secret.encode(), f"v0:{timestamp}:{body}".encode(), hashlib.sha256
    ).hexdigest()
    signature = headers.get("x-slack-signature", "")

    return hmac.compare_digest(signature.encode(), f"v0={digest}".encode())


def get_kind(event: SlackEvent) -> SlackKind | None:
    match event.get("type"):
        case "app_mention":
            return "mention"

        case "message":
            return "directMessage" if event.get("channel_type") == "im" else "message"

        case _:
            return None


def summarize_message(kind: SlackKind, event: SlackEvent) -> str:
    user, channel = event.get("user"), event.get("channel")

    match kind:
        case "message":
            return f"New Slack message from {user} in {channel}"

        case "mention":
            return f"{user} mentioned the app in {channel}"

        case "directMessage":
            return f"Direct message from {user}"

        case _:
            assert_never(kind)


def construct_message_data(event: SlackEvent, team: str | None) -> JsonObject:
    fields = {
        "channel": event.get("channel"),
        "ts": event.get("ts"),
        "thread_ts": event.get("thread_ts"),
        "user": event.get("user"),
        "text": event.get("text"),
        "team": event.get("team", team),
    }

    return {field: value for field, value in fields.items() if value is not None}


def construct_message_keys(
    account: str, kind: SlackKind, event: SlackEvent
) -> list[str]:
    if kind == "directMessage":
        return [construct_slack_key(account, kind, event.get("user"))]

    return [
        construct_slack_key(account, kind, event.get("channel")),
        construct_slack_key(account, kind),
    ]


def read_revocations(account: str, event: SlackEvent) -> list[SourceEvent]:
    tokens = read_object(event.get("tokens"))

    def revoke(reason: str, subject: str | None = None) -> RevokedAccount:
        revocation = AccountRevocation(id=account, subject=subject, reason=reason)

        return RevokedAccount(provider="slack", revocation=revocation)

    if event.get("type") == "app_uninstalled":
        return [revoke("The workspace uninstalled the Slack app")]

    if tokens.get("bot"):
        return [revoke("Slack revoked the app's bot token")]

    return [
        revoke("The human revoked the Slack app's access", subject)
        for subject in tokens.get("oauth") or []
    ]


def read_events(request: JsonObject, map: SlackEventMap | None) -> list[SourceEvent]:
    event = request.get("event")
    id = read_text(request, "event_id")
    account = read_request_account(request)
    if not isinstance(event, dict) or id is None or account is None:
        return []

    if event.get("type") in ("app_uninstalled", "tokens_revoked"):
        return read_revocations(account, event)

    typed = read_typed_event(request, event, account, id)
    if (kind := get_kind(event)) is None:
        event_keys = map(event, account) if map else []
        read = TriggerEvent(
            id=id, summary=f"Slack {event.get('type')} event", data=event
        )
    elif is_own_message(request, event) or event.get("subtype") in IGNORED_SUBTYPES:
        return typed
    else:
        event_keys = construct_message_keys(account, kind, event)
        read = TriggerEvent(
            id=id,
            summary=summarize_message(kind, event),
            data=construct_message_data(event, read_text(request, "team_id")),
        )

    if not event_keys:
        return typed

    return [ReportedEvent(event_keys=event_keys, event=read), *typed]


def is_form_encoded(headers: httpx.Headers) -> bool:
    content_type: str = headers.get("content-type", "")

    return content_type.startswith("application/x-www-form-urlencoded")


class SlackEvents:
    """Reads Slack's Events API requests, verifying each one's signature."""

    def __init__(self, signing_secret: str, map: SlackEventMap | None) -> None:
        self._signing_secret = signing_secret
        self._map = map

    async def receive(self, request: SourceRequest | httpx.Request) -> SourceDelivery:
        """Verifies a Slack request and reads the events it carries.

        Args:
            request: Slack's request.

        Returns:
            The answer to send Slack, and the events to dispatch or revoke.
        """
        received = await read_source_request(request)
        if not is_signed(self._signing_secret, received.headers, received.body):
            return SourceDelivery(
                response=SourceResponse(status=401, body="Invalid Slack signature")
            )

        if is_form_encoded(received.headers):
            return SourceDelivery(
                response=SourceResponse(status=200),
                events=read_interactions(received.body),
            )

        payload = json.loads(received.body)
        if payload.get("type") == "url_verification":
            return SourceDelivery(
                response=SourceResponse(
                    status=200,
                    headers={"content-type": "text/plain"},
                    body=str(payload.get("challenge")),
                )
            )

        is_callback = payload.get("type") == "event_callback"

        return SourceDelivery(
            response=SourceResponse(status=200),
            events=read_events(payload, self._map) if is_callback else [],
        )


def slack_events(
    *, signing_secret: str, map: SlackEventMap | None = None
) -> EventSource:
    """Reads Slack's requests, for `agent.receive_events()` at the app's Events API, interactivity and slash command Request URLs.

    It verifies each request's signature, answers Slack's URL check, and reads events and interactions under the keys
    `slack_triggers` subscribe to, leaving out the app's own actions. The URLs can share one endpoint.

    Args:
        signing_secret: The signing secret on the Slack app's Basic Information page.
        map: Assigns event keys to event types `slack_triggers` don't watch, such as `star_added`. No keys drops the event.

    Returns:
        An event source for Slack's requests.
    """
    return SlackEvents(signing_secret, map)


def watch_channel(
    kind: Literal["message", "mention"], connection: CredentialSource
) -> OnScheduleActive:
    async def activate(
        schedule: TriggerSchedule, context: TriggerContext
    ) -> TriggerActivation:
        account = await read_slack_account(context, connection)

        return TriggerActivation(
            event_keys=[
                construct_slack_key(account.id, kind, read_schedule_channel(schedule))
            ]
        )

    return activate


def watch_direct_messages(connection: CredentialSource) -> OnScheduleActive:
    async def activate(
        _: TriggerSchedule, context: TriggerContext
    ) -> TriggerActivation:
        account = await read_slack_account(context, connection)
        if account.subject is None:
            raise AgentJamError(
                "The schedule's Slack account names no human, so it can't watch their direct messages"
            )

        return TriggerActivation(
            event_keys=[
                construct_slack_key(account.id, "directMessage", account.subject)
            ]
        )

    return activate


def slack_triggers(connection: CredentialSource) -> dict[str, Trigger]:
    """Triggers that run a schedule on what `slack_events()` reads, for a skill whose connections include `connection`.

    They cover messages, one trigger per Events API type such as `reaction_added`, and one per interaction such as a
    slash `command`. Every schedule watching one gets its own run, with a message's `channel`, `ts`, `thread_ts`,
    `user`, `text` and `team`, a `SlackEventData` or a `SlackInteractionData` as `task.event.data`.

    Args:
        connection: The skill's Slack connection.

    Returns:
        The triggers, for a skill's `triggers`.
    """
    return {
        **construct_event_triggers(connection),
        **construct_interaction_triggers(connection),
        "message": Trigger(
            description="A message is posted in a channel the app is in, or in one channel when `channel` is set",
            config=CHANNEL_CONFIG,
            on_schedule_active=watch_channel("message", connection),
        ),
        "mention": Trigger(
            description="Someone mentions the app in a channel it's in, or in one channel when `channel` is set",
            config=CHANNEL_CONFIG,
            on_schedule_active=watch_channel("mention", connection),
        ),
        "directMessage": Trigger(
            description="The human who connected Slack sends the app a direct message",
            config={"type": "object", "properties": {}},
            on_schedule_active=watch_direct_messages(connection),
        ),
    }
