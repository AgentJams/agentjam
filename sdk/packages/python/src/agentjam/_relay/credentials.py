from dataclasses import dataclass
from typing import Any, Literal
from urllib.parse import urlencode

import httpx
from pydantic import TypeAdapter

from agentjam._errors import (
    AccessRequiredError,
    AgentJamError,
    ConnectionRevokedError,
    RequestRefusedError,
)
from agentjam._models import WireModel
from agentjam._providers import AccountRevocation, Tokens
from agentjam._relay.base import SecretGrant
from agentjam._relay.endpoints import AGENT_NAME_HEADER, encode_component
from agentjam._relay.grants import (
    AbandonedAuthorization,
    ClosedGrant,
    ConsumedAuthorization,
    DeniedAuthorization,
    GrantCoverage,
    GrantedAccount,
    IssuedGrant,
    LinkAuthorization,
    LinkPlacement,
    OAuthHolder,
    PinCoverage,
    Release,
    RevokedGrant,
    ScopeRequest,
    StoredGrant,
    TokenLease,
)
from agentjam._relay.profiles import get_message, parse_body
from agentjam._types import Account, ConnectionGrant
from agentjam._utils import encode_json
from agentjam._vaults.vault import UNCONNECTED_HOLDER, UnknownStateError

REFUSAL_HEADER = "x-agentjam-refusal"
"""The header the proxy names its reason in when it refuses to send a request."""

LOST_REASONS = frozenset({"missing_credential", "grant_closed"})

AWAITED_REASON = "access_required"

LOST_CREDENTIAL = "The human's credential was deleted or expired"

PROXY_PATH = "/fetch"

GRANTS_PATH = "credentials/oauth"

COVERAGE: TypeAdapter[GrantCoverage] = TypeAdapter(GrantCoverage)

ACCOUNTS: TypeAdapter[list[GrantedAccount]] = TypeAdapter(list[GrantedAccount])

PIN: TypeAdapter[PinCoverage] = TypeAdapter(PinCoverage)

PLACEMENT: TypeAdapter[LinkPlacement] = TypeAdapter(LinkPlacement)

CONSUMPTION: TypeAdapter[ConsumedAuthorization] = TypeAdapter(ConsumedAuthorization)

ABANDONMENT: TypeAdapter[AbandonedAuthorization] = TypeAdapter(AbandonedAuthorization)

LEASE: TypeAdapter[TokenLease] = TypeAdapter(TokenLease)

GRANTS: TypeAdapter[list[ConnectionGrant]] = TypeAdapter(list[ConnectionGrant])

CLOSED: TypeAdapter[list[ClosedGrant]] = TypeAdapter(list[ClosedGrant])

RELEASE: TypeAdapter[Release] = TypeAdapter(Release)


class GrantOutcome(WireModel):
    status: Literal["ready", "required"]
    url: str | None = None


def read_error_message(response: httpx.Response) -> str | None:
    error = parse_body(response).get("error")
    message = error.get("message") if isinstance(error, dict) else None

    return message if isinstance(message, str) else None


def construct_refusal_error(
    provider: str, reason: str, response: httpx.Response
) -> AgentJamError:
    message = read_error_message(response)
    if message is None:
        message = f"The credential proxy refused the request ({reason})"

    if reason in LOST_REASONS:
        return ConnectionRevokedError(provider, message)
    if reason == AWAITED_REASON:
        return AccessRequiredError(provider, message)

    return RequestRefusedError(provider, reason, message)


def construct_unreachable_error(
    provider: str, response: httpx.Response
) -> AgentJamError:
    message = read_error_message(response)
    if message is None:
        message = f"The AgentJam API answered with {response.status_code}"

    return AgentJamError(f"Couldn't reach the {provider} grant: {message}")


@dataclass(frozen=True, kw_only=True)
class RemoteOAuth:
    """Keeps the OAuth grants of connections through the grant API and credential proxy of the relay at `api_url`."""

    api_url: str
    proxy_url: str
    headers: dict[str, str]
    """The headers that authenticate the agent."""

    async def authorize(
        self, holder: OAuthHolder, scopes: ScopeRequest
    ) -> GrantCoverage:
        body = {**holder.to_wire(), **scopes.to_wire()}

        return COVERAGE.validate_python(
            await self._post(holder.provider, "authorize", body)
        )

    async def list_accounts(self, holder: OAuthHolder) -> list[GrantedAccount]:
        return ACCOUNTS.validate_python(
            await self._post(holder.provider, "accounts", holder.to_wire())
        )

    async def pin(
        self, holder: OAuthHolder, account: str, scopes: ScopeRequest
    ) -> PinCoverage:
        body = {**holder.to_wire(), "account": account, **scopes.to_wire()}

        return PIN.validate_python(await self._post(holder.provider, "pin", body))

    async def store_link(self, link: LinkAuthorization) -> LinkPlacement:
        body = {"verifier": None, **link.to_wire()}

        return PLACEMENT.validate_python(
            await self._post(link.provider, "authorizations", body)
        )

    async def consume_link(self, provider: str, state: str) -> ConsumedAuthorization:
        body = {"provider": provider, "state": state}

        return CONSUMPTION.validate_python(
            await self._post(provider, "authorizations/consume", body)
        )

    async def deny_link(self, provider: str, state: str) -> DeniedAuthorization:
        body = {"provider": provider, "state": state}
        response = await self._send("authorizations/deny", body)
        if response.status_code == 404:
            raise UnknownStateError()

        return DeniedAuthorization.model_validate(self._read(provider, response))

    async def abandon_link(self, provider: str, state: str) -> AbandonedAuthorization:
        body = {"provider": provider, "state": state}

        return ABANDONMENT.validate_python(
            await self._post(provider, "authorizations/abandoned", body)
        )

    async def store_grant(self, grant: IssuedGrant) -> StoredGrant:
        body = {"account": None, **grant.to_wire()}

        return StoredGrant.model_validate(
            await self._post(grant.provider, "grants", body)
        )

    async def lease_token(self, holder: OAuthHolder, name: str) -> TokenLease:
        body = {**holder.to_wire(), "token": name}

        return LEASE.validate_python(
            await self._proxy(holder.provider, "oauth/token", body)
        )

    async def store_refreshed(
        self, holder: OAuthHolder, version: int, tokens: dict[str, Tokens]
    ) -> bool:
        body = {
            **holder.to_wire(),
            "version": version,
            "tokens": {name: issued.to_wire() for name, issued in tokens.items()},
        }
        response = await self._send("grants/refreshed", body)
        if response.status_code == 409:
            return False

        self._read(holder.provider, response)

        return True

    async def abandon_lease(self, holder: OAuthHolder, version: int) -> None:
        body = {**holder.to_wire(), "version": version}
        await self._post(holder.provider, "grants/abandoned", body)

    async def report_lost(self, holder: OAuthHolder, reason: str) -> ClosedGrant:
        body = {**holder.to_wire(), "reason": reason}

        return ClosedGrant.model_validate(
            await self._post(holder.provider, "grants/lost", body)
        )

    async def read_account(self, holder: OAuthHolder) -> Account | None:
        response = await self._send("grants/account", holder.to_wire())
        if response.status_code == 404:
            raise ConnectionRevokedError(holder.provider, UNCONNECTED_HOLDER)
        if response.status_code == 409:
            message = read_error_message(response)
            raise AccessRequiredError(
                holder.provider, message or "The AgentJam API answered with 409"
            )

        account = self._read(holder.provider, response)

        return Account.model_validate(account) if account is not None else None

    async def release(self, holder: OAuthHolder) -> Release:
        return RELEASE.validate_python(
            await self._proxy(holder.provider, "oauth/release", holder.to_wire())
        )

    async def revoke(
        self, provider: str, principal: str, account: str | None = None
    ) -> RevokedGrant:
        body = {"provider": provider, "principal": principal}
        if account is not None:
            body["account"] = account

        return RevokedGrant.model_validate(
            await self._proxy(provider, "oauth/revoke", body)
        )

    async def revoke_account(
        self, provider: str, revocation: AccountRevocation
    ) -> list[ClosedGrant]:
        body = {"provider": provider, **revocation.to_wire()}
        revoked = await self._post(provider, "accounts/revoke", body)

        return CLOSED.validate_python(revoked["revoked"])

    async def list_holders(self, provider: str) -> list[ConnectionGrant]:
        response = await self._send(f"holders?{urlencode({'provider': provider})}")

        return GRANTS.validate_python(self._read(provider, response))

    async def _post(self, provider: str, path: str, body: dict[str, Any]) -> Any:
        return self._read(provider, await self._send(path, body))

    async def _send(
        self, path: str, body: dict[str, Any] | None = None
    ) -> httpx.Response:
        url = f"{self.api_url}/{GRANTS_PATH}/{path}"

        async with httpx.AsyncClient() as client:
            if body is None:
                return await client.get(url, headers=self.headers)

            return await client.post(
                url,
                headers={**self.headers, "content-type": "application/json"},
                content=encode_json(body),
            )

    def _read(self, provider: str, response: httpx.Response) -> Any:
        if not response.is_success:
            raise construct_unreachable_error(provider, response)

        return response.json()["data"]

    async def _proxy(self, provider: str, path: str, body: dict[str, Any]) -> Any:
        async with httpx.AsyncClient() as client:
            response = await client.post(
                f"{self.proxy_url}/{path}",
                headers={**self.headers, "content-type": "application/json"},
                content=encode_json(body),
            )

        reason = response.headers.get(REFUSAL_HEADER)
        if reason is not None:
            raise construct_refusal_error(provider, reason, response)

        if not response.is_success:
            raise construct_unreachable_error(provider, response)

        return response.json()


@dataclass(frozen=True, kw_only=True)
class RemoteCredentials:
    """Reaches the credentials the AgentJam platform holds for secret connections and OAuth grants, through its API and credential proxy."""

    api_url: str
    proxy_url: str
    api_key: str
    name: str

    @property
    def oauth(self) -> RemoteOAuth:
        return RemoteOAuth(
            api_url=self.api_url,
            proxy_url=self.proxy_url,
            headers=self._compute_authentication_headers(),
        )

    async def authorize(self, grant: SecretGrant) -> str | None:
        outcome = GrantOutcome.model_validate(
            await self._post("credentials/grants", grant)
        )

        return outcome.url if outcome.status == "required" else None

    async def release(self, grant: SecretGrant) -> None:
        await self._post("credentials/grants/release", grant)

    async def config(self, grant: SecretGrant) -> dict[str, str]:
        config: dict[str, str] | None = await self._post(
            "credentials/grants/config", grant
        )
        if config is None:
            raise ConnectionRevokedError(grant.provider, LOST_CREDENTIAL)

        return config

    async def fetch(self, grant: SecretGrant, request: httpx.Request) -> httpx.Response:
        headers = httpx.Headers(request.headers)
        headers.pop("host", None)
        headers.update(self._compute_proxy_headers(grant, str(request.url)))
        proxied = httpx.Request(
            request.method,
            f"{self.proxy_url}{PROXY_PATH}",
            headers=headers,
            stream=request.stream,
        )

        async with httpx.AsyncClient() as client:
            response = await client.send(proxied, follow_redirects=False)

        reason = response.headers.get(REFUSAL_HEADER)
        if reason is None:
            return response

        raise construct_refusal_error(grant.provider, reason, response)

    def _compute_authentication_headers(self) -> dict[str, str]:
        return {
            "authorization": f"Bearer {self.api_key}",
            AGENT_NAME_HEADER: encode_component(self.name),
        }

    def _compute_proxy_headers(self, grant: SecretGrant, target: str) -> dict[str, str]:
        return {
            **self._compute_authentication_headers(),
            "x-agentjam-requester": grant.requester,
            "x-agentjam-holder": grant.id,
            "x-agentjam-provider": grant.provider,
            "x-agentjam-target": target,
        }

    async def _post(self, path: str, grant: SecretGrant) -> Any:
        body = {
            "requester": grant.requester,
            "id": grant.id,
            "provider": grant.provider,
        }

        async with httpx.AsyncClient() as client:
            response = await client.post(
                f"{self.api_url}/{path}",
                headers={
                    **self._compute_authentication_headers(),
                    "content-type": "application/json",
                },
                content=encode_json(body),
            )

        if not response.is_success:
            raise AgentJamError(
                f"Couldn't reach the {grant.provider} credential: {get_message(response)}"
            )

        return response.json()["data"]
