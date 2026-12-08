import os
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import TypedDict, TypeVar

from agentjam._connections import (
    AccountSelector,
    OAuthConnection,
    oauth_connection,
)
from agentjam._errors import AgentJamError
from agentjam._providers import OAuthProfile
from agentjam._secrets import construct_secret_connection
from agentjam._types import AllowedRequest, ConnectionScopes, SecretConnection

Field = TypeVar("Field", bound=str)


class OAuthPresetOptions(TypedDict, total=False):
    """Options every platform's connection preset takes, such as `github_connection()`.

    Each of `client_id`, `client_secret` and `redirect_uri` left out is read from the platform's environment variable,
    such as `GITHUB_CLIENT_ID`.
    """

    client_id: str
    """The OAuth client id the provider issued to the executor."""
    client_secret: str
    """The OAuth client secret the provider issued to the executor."""
    redirect_uri: str
    """The executor's callback URL registered with the provider, which passes each request to `agent.receive_oauth()`, or to `callback()` on a custom server."""
    access_url: str
    """Where a connected human changes what the executor reaches. Defaults to the provider's own page, else a fresh consent link."""
    revoke_on_end: bool
    """Whether to revoke access with the provider once no task or schedule uses a grant."""
    select: AccountSelector
    """Reads the id or address of the account a proposal uses, such as its `account` input, which skips the chooser."""
    label: str
    """The provider's name on the pages the human sees, such as "Google" in "Connect another Google account". Defaults to the platform's name."""
    icon: str
    """An inline `<svg>` drawn beside the provider's buttons on the account chooser, such as its logo. The page includes it as is, so never build it from untrusted input. Defaults to the platform's logo."""


@dataclass(frozen=True, kw_only=True)
class OAuthPlatform:
    provider: str
    profile: OAuthProfile
    prefix: str
    """The prefix of the platform's environment variables, such as `GITHUB` for `GITHUB_CLIENT_ID`."""
    label: str
    """The platform's name on the pages the human sees, such as "GitHub"."""
    icon: str
    """The platform's logo, as an inline `<svg>`."""


def read_client_setting(
    provider: str, option: str, variable: str, value: str | None
) -> str:
    resolved = os.environ.get(variable) if value is None else value
    if not resolved:
        raise AgentJamError(
            f"The {provider} connection needs a {option} option or the {variable} environment variable"
        )

    return resolved


def construct_oauth_preset(
    platform: OAuthPlatform, scopes: ConnectionScopes, options: OAuthPresetOptions
) -> OAuthConnection:
    """Builds a platform's OAuth connection, reading each client setting `options` leave out from its environment variables."""
    provider, prefix = platform.provider, platform.prefix

    return oauth_connection(
        provider=provider,
        scopes=scopes,
        profile=platform.profile,
        client_id=read_client_setting(
            provider, "client_id", f"{prefix}_CLIENT_ID", options.get("client_id")
        ),
        client_secret=read_client_setting(
            provider,
            "client_secret",
            f"{prefix}_CLIENT_SECRET",
            options.get("client_secret"),
        ),
        redirect_uri=read_client_setting(
            provider,
            "redirect_uri",
            f"{prefix}_REDIRECT_URI",
            options.get("redirect_uri"),
        ),
        access_url=options.get("access_url"),
        revoke_on_end=options.get("revoke_on_end", False),
        select=options.get("select"),
        label=options.get("label", platform.label),
        icon=options.get("icon", platform.icon),
    )


@dataclass(frozen=True, kw_only=True)
class SecretPlatform:
    provider: str
    fields: tuple[str, ...]
    """The name of each field the platform's credential has."""


def construct_secret_preset(
    platform: SecretPlatform,
    allow: Sequence[AllowedRequest] | None,
    descriptions: Mapping[Field, str] | None,
) -> SecretConnection:
    """Builds a platform's secret connection, with `descriptions` replacing the defaults of the fields they name."""
    return construct_secret_connection(
        provider=platform.provider,
        fields=platform.fields,
        descriptions=descriptions,
        allow=allow,
    )
