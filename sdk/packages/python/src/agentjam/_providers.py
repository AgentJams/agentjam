import json
import re
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Annotated, Any, TypeAlias
from urllib.parse import quote

import httpx
from pydantic import BeforeValidator, PlainSerializer

from agentjam._errors import AgentJamError
from agentjam._models import WireModel
from agentjam._types import Account
from agentjam._utils import decode_base64url


def parse_epoch_milliseconds(value: object) -> object:
    if isinstance(value, int | float) and not isinstance(value, bool):
        return datetime.fromtimestamp(value / 1000, UTC)

    return value


def format_epoch_milliseconds(moment: datetime) -> int:
    return round(moment.timestamp() * 1000)


EpochMilliseconds: TypeAlias = Annotated[
    datetime,
    BeforeValidator(parse_epoch_milliseconds),
    PlainSerializer(format_epoch_milliseconds, return_type=int, when_used="json"),
]
"""A moment saved as milliseconds since the epoch, the shape every AgentJam SDK reads from a shared store."""

TokenResponse: TypeAlias = dict[str, Any]
"""A token endpoint's JSON response, as the provider sent it."""

DEFAULT_TOKEN = "default"
"""The name of the only token a standard provider issues."""


class OAuthEndpoints(WireModel):
    """A provider's OAuth 2.0 endpoints, plus extra `params` for its authorization URL."""

    authorize: str
    """The URL where the human grants access."""
    token: str
    """The URL that exchanges codes and refresh tokens for access tokens."""
    revoke: str | None = None
    """The URL that revokes a token, if the provider has one."""
    params: dict[str, str] | None = None
    """Extra query parameters for the authorization URL."""


class Tokens(WireModel):
    """An access token, with the refresh token that renews it if the provider issued one."""

    access_token: str
    refresh_token: str | None = None
    expires_at: EpochMilliseconds | None = None
    """When the access token expires."""


class OAuthClient(WireModel):
    """The client credentials the provider issued to the executor."""

    client_id: str
    client_secret: str


class TokenError(WireModel):
    """Why the provider refused a token request."""

    code: str
    """The provider's error code, such as `invalid_grant`."""
    description: str | None = None
    """The provider's explanation, if it sent one."""


class AccountRevocation(WireModel):
    """An account that lost access with the provider, such as a Slack workspace that uninstalled the app."""

    id: str
    """The account's id with the provider."""
    subject: str | None = None
    """The person whose access ended, or None when it ended for everyone who connected the account."""
    reason: str
    """Why access ended, shown to the requesters whose tasks and schedules it ends."""


class ParsedTokens(WireModel):
    """The tokens a token response issued."""

    tokens: dict[str, Tokens]
    """The tokens issued, keyed by name. A provider that issues one token names it `default`."""
    scopes: dict[str, list[str]] | None = None
    """The scopes granted to each token. A token left out is granted every scope requested for it."""
    account: Account | None = None
    """The account the tokens are for, if the response says."""


@dataclass(frozen=True, kw_only=True)
class OAuthProfile:
    """How to run a provider's OAuth 2.0 flow, which `dataclasses.replace()` can adjust.

    `oauth_connection()` knows Google's, GitHub's, GitHub Apps' and Slack's, and `construct_standard_profile()`
    builds one for any provider that follows the standard.
    """

    endpoints: OAuthEndpoints
    pkce: bool
    """Whether authorizations send a PKCE challenge and code exchanges its verifier."""
    default_token: str
    """The token that list-form scopes are requested for, and that `token()` returns unless told another."""
    shared_tokens: list[str]
    """The tokens every human who connects the same account shares, revoked only once none of them uses it."""
    implied_scopes: dict[str, list[str]]
    """Invariant: maps a scope to every scope it implies, including the ones its implied scopes imply."""
    lost_grant_errors: list[str]
    """The token error codes that mean the human revoked access or the grant expired."""
    construct_authorize_params: Callable[[dict[str, list[str]]], dict[str, str]]
    """Returns the authorization URL's query parameters that request each token's scopes, plus any the provider needs."""
    parse_tokens: Callable[[TokenResponse, Mapping[str, Tokens] | None], ParsedTokens]
    """Reads the tokens out of a successful token response, keeping earlier values the response leaves out."""
    read_error: Callable[[httpx.Response, TokenResponse], TokenError | None]
    """Returns why the provider refused a token request, or None if it succeeded."""
    revoke_tokens: Callable[[Tokens, OAuthClient], Awaitable[None]]
    """Revokes one of a grant's tokens, raising if the provider refuses, or returns when the provider can't revoke."""
    fetch_account: Callable[[Tokens, Account | None], Awaitable[Account]] | None = None
    """Asks the provider which account the tokens reach after a code exchange, given the account its response named, if any."""
    construct_access_url: Callable[[OAuthClient], str] | None = None
    """Returns where a human who already connected changes what the executor reaches, for providers with such a page."""
    construct_account_params: Callable[[str | None], dict[str, str]] | None = None
    """Returns the extra query parameters of a link that connects one particular account, such as `prompt=select_account`.

    They let the human pick the account and suggest the login hint passed in, for providers whose humans have several.
    """


async def post_form(
    url: str, form: Mapping[str, str], headers: Mapping[str, str] | None = None
) -> httpx.Response:
    async with httpx.AsyncClient() as client:
        return await client.post(
            url,
            data=dict(form),
            headers={
                "content-type": "application/x-www-form-urlencoded",
                **(headers or {}),
            },
        )


def encode_component(text: str) -> str:
    return quote(text, safe="!~*'()")


def read_string(body: TokenResponse, key: str) -> str | None:
    value = body.get(key)

    return value if isinstance(value, str) else None


def read_number(body: TokenResponse, key: str) -> float | None:
    value = body.get(key)

    return (
        value
        if isinstance(value, int | float) and not isinstance(value, bool)
        else None
    )


def parse_scopes(scope: str) -> list[str]:
    return [granted for granted in re.split(r"[\s,]+", scope) if granted]


def read_id_token_claims(body: TokenResponse) -> dict[str, Any] | None:
    """Reads the claims of the ID token a token endpoint sent straight back, which needs no verifying since it came over TLS."""
    id_token = body.get("id_token")
    if not isinstance(id_token, str):
        return None

    claims: dict[str, Any] = json.loads(decode_base64url(id_token.split(".")[1]))

    return claims


def parse_standard_token(body: TokenResponse, previous: Tokens | None = None) -> Tokens:
    """Reads an access token, its refresh token and its expiry from a token response's standard fields.

    Custom profiles reuse it for each token a response nests, such as Slack's user token.

    Args:
        body: The token response, or the object nested in it that holds one token.
        previous: The token's earlier values, whose refresh token is kept when the response leaves it out.

    Returns:
        The token.

    Raises:
        AgentJamError: If the response has no access token.
    """
    access_token = read_string(body, "access_token")
    if not access_token:
        raise AgentJamError("The provider's token response has no access_token")

    refresh_token = read_string(body, "refresh_token")
    if refresh_token is None and previous is not None:
        refresh_token = previous.refresh_token

    expires_in = read_number(body, "expires_in")
    expires_at = (
        None
        if expires_in is None
        else datetime.now(UTC) + timedelta(seconds=expires_in)
    )

    return Tokens(
        access_token=access_token, refresh_token=refresh_token, expires_at=expires_at
    )


def parse_standard_tokens(
    body: TokenResponse, previous: Mapping[str, Tokens] | None
) -> ParsedTokens:
    scope = read_string(body, "scope")

    return ParsedTokens(
        tokens={
            DEFAULT_TOKEN: parse_standard_token(
                body, previous.get(DEFAULT_TOKEN) if previous else None
            )
        },
        scopes={DEFAULT_TOKEN: parse_scopes(scope)} if scope is not None else None,
    )


# WARNING: some providers, such as GitHub, answer a refused token request with a successful status.
def read_standard_error(
    response: httpx.Response, body: TokenResponse
) -> TokenError | None:
    code = read_string(body, "error")
    if response.is_success and code is None:
        return None

    return TokenError(
        code=code if code is not None else f"status {response.status_code}",
        description=read_string(body, "error_description"),
    )


def construct_standard_profile(endpoints: OAuthEndpoints) -> OAuthProfile:
    """Builds the profile of a provider that follows the OAuth 2.0 standard, with PKCE, space-separated scopes and RFC 7009 revocation.

    Adjust a hook with `dataclasses.replace()`, such as `replace(construct_standard_profile(endpoints), pkce=False)`.

    Args:
        endpoints: The provider's endpoints.

    Returns:
        The provider's profile.
    """

    def construct_authorize_params(scopes: dict[str, list[str]]) -> dict[str, str]:
        return {
            **(endpoints.params or {}),
            "scope": " ".join(scopes.get(DEFAULT_TOKEN, [])),
        }

    async def revoke_tokens(tokens: Tokens, _: OAuthClient) -> None:
        if endpoints.revoke is None:
            return

        response = await post_form(
            endpoints.revoke, {"token": tokens.refresh_token or tokens.access_token}
        )
        if not response.is_success:
            raise AgentJamError(
                f"The provider refused to revoke the grant (status {response.status_code})"
            )

    return OAuthProfile(
        endpoints=endpoints,
        pkce=True,
        default_token=DEFAULT_TOKEN,
        shared_tokens=[],
        implied_scopes={},
        lost_grant_errors=["invalid_grant"],
        construct_authorize_params=construct_authorize_params,
        parse_tokens=parse_standard_tokens,
        read_error=read_standard_error,
        revoke_tokens=revoke_tokens,
    )
