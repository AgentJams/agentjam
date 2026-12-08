from collections.abc import Mapping
from dataclasses import replace
from typing import Any, Unpack

import httpx

from agentjam._connections import OAuthConnection
from agentjam._errors import AgentJamError
from agentjam._presets import OAuthPlatform, OAuthPresetOptions, construct_oauth_preset
from agentjam._providers import (
    DEFAULT_TOKEN,
    OAuthEndpoints,
    ParsedTokens,
    TokenResponse,
    Tokens,
    construct_standard_profile,
    parse_standard_tokens,
    read_id_token_claims,
)
from agentjam._types import Account

USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo"

IDENTITY_SCOPES = ("openid", "email")
"""The scopes every authorization asks for besides the skill's, so Google names the account in an ID token."""

STANDARD_PROFILE = construct_standard_profile(
    OAuthEndpoints(
        authorize="https://accounts.google.com/o/oauth2/v2/auth",
        token="https://oauth2.googleapis.com/token",
        revoke="https://oauth2.googleapis.com/revoke",
        params={
            "access_type": "offline",
            "prompt": "consent",
            "include_granted_scopes": "true",
        },
    )
)


def construct_account(claims: Mapping[str, Any]) -> Account:
    return Account(id=claims["sub"], name=claims.get("email"))


def read_identity(body: TokenResponse) -> Account | None:
    claims = read_id_token_claims(body)

    return construct_account(claims) if claims is not None else None


def construct_google_params(scopes: dict[str, list[str]]) -> dict[str, str]:
    requested = dict.fromkeys([*scopes.get(DEFAULT_TOKEN, []), *IDENTITY_SCOPES])

    return STANDARD_PROFILE.construct_authorize_params(scopes) | {
        "scope": " ".join(requested)
    }


def construct_google_account_params(login_hint: str | None) -> dict[str, str]:
    hint = {"login_hint": login_hint} if login_hint is not None else {}

    return {"prompt": "consent select_account", **hint}


async def fetch_google_account(tokens: Tokens, named: Account | None) -> Account:
    if named is not None:
        return named

    async with httpx.AsyncClient() as client:
        response = await client.get(
            USERINFO_URL, headers={"authorization": f"Bearer {tokens.access_token}"}
        )

    if not response.is_success:
        raise AgentJamError(
            f"Google refused to name the connected account (status {response.status_code})"
        )

    return construct_account(response.json())


def parse_google_tokens(
    body: TokenResponse, previous: Mapping[str, Tokens] | None
) -> ParsedTokens:
    parsed = parse_standard_tokens(body, previous)

    return parsed.model_copy(update={"account": read_identity(body)})


google_profile = replace(
    STANDARD_PROFILE,
    construct_authorize_params=construct_google_params,
    construct_account_params=construct_google_account_params,
    fetch_account=fetch_google_account,
    parse_tokens=parse_google_tokens,
)
"""How to run Google's OAuth flow, which asks for offline access so a grant keeps working between tasks.

Every authorization also asks for `openid` and `email`, so the account is the human's Google id, named by their address.
"""

GOOGLE_ICON = '<svg viewBox="0 0 24 24"><path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/><path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/><path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"/><path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"/></svg>'

GOOGLE = OAuthPlatform(
    provider="google",
    profile=google_profile,
    prefix="GOOGLE",
    label="Google",
    icon=GOOGLE_ICON,
)


def google_connection(
    *, scopes: list[str], **options: Unpack[OAuthPresetOptions]
) -> OAuthConnection:
    """Connects a skill to a human's Google account.

    The client settings left out are read from `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `GOOGLE_REDIRECT_URI`.

    Args:
        scopes: The scopes to request, such as `https://www.googleapis.com/auth/gmail.readonly`.
        **options: The client settings that override the environment's.

    Returns:
        A connection to list in a skill's `connections`.

    Raises:
        AgentJamError: If a client setting is neither passed nor set in the environment.
    """
    return construct_oauth_preset(GOOGLE, scopes, options)
