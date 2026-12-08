from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass

import httpx

from agentjam._errors import AgentJamError
from agentjam._relay.base import SecretGrant
from agentjam._utils import resolve_value


@dataclass(frozen=True, kw_only=True)
class SecretStub:
    """A stand-in for a provider credential that a `MemoryRelay` holds for every human."""

    base_url: str | None = None
    """The base URL relative requests resolve against. Defaults to `https://<provider>.test`."""
    config: Mapping[str, str] | None = None
    """The non-secret fields `connection_config()` returns. Defaults to the base URL as `baseUrl`."""
    fetch: (
        Callable[[httpx.Request], Awaitable[httpx.Response] | httpx.Response] | None
    ) = None
    """Answers each request a task sends through `connection_fetch()`, in place of the provider. Defaults to an empty 200."""


def find_base(provider: str, stub: SecretStub) -> str:
    return f"https://{provider}.test" if stub.base_url is None else stub.base_url


class StubChannel:
    """Hands each request of a secret connection to its provider's stub, which holds the credential for every human."""

    def __init__(self, stubs: Mapping[str, SecretStub]) -> None:
        self._stubs = stubs

    async def authorize(self, grant: SecretGrant) -> str | None:
        self._find_stub(grant)

        return None

    async def release(self, grant: SecretGrant) -> None:
        pass

    async def config(self, grant: SecretGrant) -> dict[str, str]:
        stub = self._find_stub(grant)
        if stub.config is not None:
            return dict(stub.config)

        base = httpx.URL(find_base(grant.provider, stub))

        return {"baseUrl": str(base.copy_with(path=base.path))}

    async def fetch(self, grant: SecretGrant, request: httpx.Request) -> httpx.Response:
        stub = self._find_stub(grant)
        target = str(request.url)
        is_path = target.startswith("/") and not target.startswith("//")
        base = find_base(grant.provider, stub).removesuffix("/")
        resolved = httpx.Request(
            request.method,
            f"{base}{target}" if is_path else target,
            headers=request.headers,
            content=await request.aread(),
        )

        if stub.fetch is None:
            return httpx.Response(200, request=resolved)

        return await resolve_value(stub.fetch(resolved))

    def _find_stub(self, grant: SecretGrant) -> SecretStub:
        stub = self._stubs.get(grant.provider)
        if stub is None:
            raise AgentJamError(
                f"This MemoryRelay holds no {grant.provider} credential, so pass a stub for it in secrets"
            )

        return stub
