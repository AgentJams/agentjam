import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import replace
from typing import Any, Literal, TypeGuard, TypeVar, get_args
from urllib.parse import urlsplit

import httpx

from agentjam._connections import (
    AuthorizeRequest,
    ConnectionGrant,
    ConnectionHolder,
    ConnectionListener,
    CredentialSource,
)
from agentjam._errors import AgentJamError
from agentjam._relay.base import CredentialChannel, SecretGrant
from agentjam._types import (
    AllowedRequest,
    CustomConnectionSpec,
    HeaderAuth,
    HttpMethod,
    SecretAuth,
    SecretAuthField,
    SecretConnection,
)

Name = TypeVar("Name", bound=str)

PROVIDER_PATTERN = re.compile(r"[a-z0-9_-]{1,64}")

PRESET_PROVIDERS = ("datadog", "grafana", "splunk", "posthog")

AUTH_FIELDS: tuple[SecretAuthField, ...] = get_args(SecretAuthField)

MAX_TITLE_LENGTH = 100

HEADER_NAME_PATTERN = re.compile(r"[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,100}")

HTTP_METHODS: tuple[HttpMethod, ...] = get_args(HttpMethod)

ALLOWED_PATH_PATTERN = re.compile(r"/[\w\-.~%!$&'()*+,;=:@/]*", re.ASCII)

DOT_SEGMENT_PATTERN = re.compile(r"(^|/)\.\.?(/|$)")


def is_path(path: str) -> bool:
    is_absolute = ALLOWED_PATH_PATTERN.fullmatch(path) is not None

    return is_absolute and DOT_SEGMENT_PATTERN.search(path) is None


def find_request_problem(request: AllowedRequest) -> str | None:
    if request.method not in HTTP_METHODS:
        return f"A secret connection allows only {', '.join(HTTP_METHODS)} requests, not {request.method}"

    if not is_path(request.path):
        return f'The allowed path "{request.path}" must start with / and hold no query, fragment, or . or .. segment'

    return None


def find_base_url_problem(base_url: str) -> str | None:
    url = urlsplit(base_url)
    if not url.scheme or not url.netloc:
        return f'The base URL "{base_url}" isn\'t a URL'

    if url.scheme != "https":
        return f"The base URL {base_url} must use HTTPS"

    if url.username or url.password or url.query or url.fragment:
        return f"The base URL {base_url} can't carry credentials, a query or a fragment"

    return None


def find_connection_problem(
    provider: str,
    fields: Sequence[str],
    descriptions: Mapping[str, str],
    allow: Sequence[AllowedRequest],
) -> str | None:
    if not PROVIDER_PATTERN.fullmatch(provider):
        return f'"{provider}" isn\'t a provider, which is 1 to 64 lowercase letters, digits, hyphens or underscores'

    if unknown := next((name for name in descriptions if name not in fields), None):
        return f'The {provider} connection has no "{unknown}" field to describe'

    return next(filter(None, map(find_request_problem, allow)), None)


def find_spec_problem(provider: str, spec: CustomConnectionSpec) -> str | None:
    if provider in PRESET_PROVIDERS:
        return f"Connect to {provider} with {provider}_connection(), which knows its credential"

    if spec.title is not None and not 0 < len(spec.title) <= MAX_TITLE_LENGTH:
        return f"The {provider} connection's title must be 1 to {MAX_TITLE_LENGTH} characters"

    if isinstance(spec.auth, HeaderAuth) and not HEADER_NAME_PATTERN.fullmatch(
        spec.auth.name
    ):
        return f'"{spec.auth.name}" isn\'t a header name'

    if spec.base_url is not None and (problem := find_base_url_problem(spec.base_url)):
        return problem

    if spec.probe is not None and not is_path(spec.probe):
        return f'The probe path "{spec.probe}" must start with / and hold no query, fragment, or . or .. segment'

    return None


def construct_secret_connection(
    *,
    provider: str,
    fields: Sequence[str],
    descriptions: Mapping[Name, str] | None,
    allow: Sequence[AllowedRequest] | None,
) -> SecretConnection:
    """Builds a secret connection to `provider` that asks for `fields`, without a spec."""
    described: dict[str, str] | None = (
        dict(descriptions.items()) if descriptions is not None else None
    )
    if problem := find_connection_problem(
        provider, fields, described or {}, allow or []
    ):
        raise AgentJamError(problem)

    return SecretConnection(
        provider=provider,
        descriptions=described,
        allow=list(allow) if allow is not None else None,
    )


def secret_connection(
    *,
    provider: str,
    title: str | None = None,
    auth: SecretAuth | None = None,
    base_url: str | None = None,
    probe: str | None = None,
    descriptions: Mapping[SecretAuthField, str] | None = None,
    allow: Sequence[AllowedRequest] | None = None,
) -> SecretConnection:
    """Connects a skill to an API key for a provider with no preset, such as Statuspage.

    The requester's human enters the base URL and key once in a form the platform hosts, and tasks send requests
    through `connection_fetch()`, which the platform forwards with the key added, so the agent never sees it.

    Args:
        provider: The provider the credential is for, as 1 to 64 lowercase letters, digits, hyphens or underscores.
        title: The provider's name as the form shows it. Defaults to `provider`.
        auth: How requests carry the API key. Defaults to `BearerAuth()`, which sends `Authorization: Bearer <apiKey>`.
        base_url: The base URL the form pre-fills, which the human confirms or changes.
        probe: A path under the base URL that a GET checks the key against on submit. Skipped when left out.
        descriptions: What the human should enter for `baseUrl` or `apiKey`, replacing the defaults.
        allow: The only requests the skill may send with the credential. Defaults to any request under the base URL.

    Returns:
        A connection to list in a skill's `connections`.

    Raises:
        AgentJamError: If `provider` isn't a provider name or has a preset, a header name, base URL, probe path or
            allowed request is invalid, or `descriptions` names a field the connection doesn't ask for.
    """
    spec = CustomConnectionSpec(title=title, auth=auth, base_url=base_url, probe=probe)
    if problem := find_spec_problem(provider, spec):
        raise AgentJamError(problem)

    connection = construct_secret_connection(
        provider=provider, fields=AUTH_FIELDS, descriptions=descriptions, allow=allow
    )

    return replace(connection, spec=spec)


def is_secret_connection(connection: object) -> TypeGuard[SecretConnection]:
    return getattr(connection, "kind", None) == "secret"


class SecretSource(CredentialSource):
    """A secret connection bound to the relay connection that reaches its credential."""

    kind: Literal["secret"] = "secret"

    def __init__(self, provider: str, channel: Callable[[], CredentialChannel]) -> None:
        self.provider = provider
        self.scopes = []
        self._channel = channel

    @property
    def revoke_on_end(self) -> bool:
        return True

    async def authorize(
        self, grant: ConnectionGrant, request: AuthorizeRequest | None = None
    ) -> str | None:
        return await self._channel().authorize(self._construct_grant(grant))

    async def token(self, holder: ConnectionHolder, name: str | None = None) -> str:
        raise AgentJamError(
            f"The {self.provider} connection is a secret connection, whose credential the agent never sees, so send its requests with connection_fetch()"
        )

    async def release(self, holder: ConnectionHolder) -> None:
        await self._channel().release(self._construct_grant(holder))

    async def hand_over(
        self, from_holder: ConnectionHolder, to_holder: ConnectionHolder
    ) -> None:
        """Does nothing, since the network itself moves a completed task's grant to the subscription the task starts."""

    def watch(self, listener: ConnectionListener) -> Callable[[], None]:
        return lambda: None

    async def fetch(
        self,
        holder: ConnectionHolder,
        url: str,
        *,
        method: str = "GET",
        headers: Mapping[str, str] | None = None,
        content: bytes | str | None = None,
        json: Any = None,
    ) -> httpx.Response:
        request = httpx.Request(
            method, url, headers=headers, content=content, json=json
        )

        return await self._channel().fetch(self._construct_grant(holder), request)

    async def config(self, holder: ConnectionHolder) -> dict[str, str]:
        return await self._channel().config(self._construct_grant(holder))

    def _construct_grant(self, holder: ConnectionHolder) -> SecretGrant:
        return SecretGrant(
            requester=holder.requester, id=holder.id, provider=self.provider
        )


def construct_secret_source(
    connection: SecretConnection, channel: Callable[[], CredentialChannel]
) -> SecretSource:
    """Binds a secret connection to the channel of the relay connection, which `channel` returns once connected."""
    return SecretSource(connection.provider, channel)


def is_secret_source(source: CredentialSource) -> TypeGuard[SecretSource]:
    return isinstance(source, SecretSource)
