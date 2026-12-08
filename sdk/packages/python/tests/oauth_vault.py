import json
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from functools import partial
from typing import Any
from urllib.parse import unquote
from uuid import uuid4

import httpx
from pydantic_core import to_jsonable_python

from agentjam._errors import AccessRequiredError, ConnectionRevokedError
from agentjam._providers import AccountRevocation, Tokens
from agentjam._relay.credentials import REFUSAL_HEADER
from agentjam._relay.endpoints import AGENT_NAME_HEADER
from agentjam._relay.grant_book import GrantBook, HeldWork, RevocationNotice
from agentjam._relay.grants import (
    ClosedGrant,
    IssuedGrant,
    LinkAuthorization,
    LinkHolder,
    OAuthHolder,
    ScopeRequest,
)
from agentjam._types import Account, ConnectionHolder
from agentjam._vaults.vault import UnknownStateError

Scopes = dict[str, list[str]]

Body = dict[str, Any]

Route = Callable[[GrantBook, Body], Awaitable[Any]]

API_PREFIX = "/credentials/oauth/"

PROXY_PREFIX = "/proxy/oauth/"

NO_SCOPES = ScopeRequest(requested={}, implied_scopes={})


@dataclass(frozen=True)
class VaultRequest:
    """A request the vault received, by the agent that sent it."""

    path: str
    agent: str
    body: Body


@dataclass(kw_only=True)
class Grant:
    """A grant a test stores as if a human had connected."""

    tokens: dict[str, Body] = field(
        default_factory=lambda: {"default": {"accessToken": "access-1"}}
    )
    scopes: Scopes = field(default_factory=dict)
    account: Body | None = None
    holders: list[Body] = field(default_factory=list)
    revoke_on_end: bool = False


class StaleVersionError(Exception):
    pass


def read_holder(body: Body) -> OAuthHolder:
    return OAuthHolder.model_validate(body)


async def store_refreshed(book: GrantBook, body: Body) -> None:
    tokens = {
        name: Tokens.model_validate(issued) for name, issued in body["tokens"].items()
    }
    if not await book.store_refreshed(read_holder(body), body["version"], tokens):
        raise StaleVersionError("A newer refresh was stored")


async def abandon_lease(book: GrantBook, body: Body) -> None:
    await book.abandon_lease(read_holder(body), body["version"])


async def revoke_account(book: GrantBook, body: Body) -> Body:
    revocation = AccountRevocation.model_validate(body)

    return {"revoked": await book.revoke_account(body["provider"], revocation)}


API_ROUTES: dict[str, Route] = {
    "POST authorize": lambda book, body: book.authorize(
        read_holder(body), ScopeRequest.model_validate(body)
    ),
    "POST accounts": lambda book, body: book.list_accounts(read_holder(body)),
    "POST pin": lambda book, body: book.pin(
        read_holder(body), body["account"], ScopeRequest.model_validate(body)
    ),
    "POST authorizations": lambda book, body: book.store_link(
        LinkAuthorization.model_validate(body)
    ),
    "POST authorizations/consume": lambda book, body: book.consume_link(
        body["provider"], body["state"]
    ),
    "POST authorizations/deny": lambda book, body: book.deny_link(
        body["provider"], body["state"]
    ),
    "POST authorizations/abandoned": lambda book, body: book.abandon_link(
        body["provider"], body["state"]
    ),
    "POST grants": lambda book, body: book.store_grant(
        IssuedGrant.model_validate(body)
    ),
    "POST grants/refreshed": store_refreshed,
    "POST grants/abandoned": abandon_lease,
    "POST grants/lost": lambda book, body: book.report_lost(
        read_holder(body), body["reason"]
    ),
    "POST grants/account": lambda book, body: book.read_account(read_holder(body)),
    "POST accounts/revoke": revoke_account,
    "GET holders": lambda book, body: book.list_holders(body.get("provider", "")),
}

PROXY_ROUTES: dict[str, Route] = {
    "POST token": lambda book, body: book.lease_token(read_holder(body), body["token"]),
    "POST release": lambda book, body: book.release(read_holder(body)),
    "POST revoke": lambda book, body: book.revoke(
        body["provider"], body["principal"], body.get("account")
    ),
}


def describe_error(error: Exception) -> str:
    if isinstance(error, ConnectionRevokedError | AccessRequiredError):
        return error.reason

    return str(error)


def fail(
    status: int, message: str, headers: dict[str, str] | None = None
) -> httpx.Response:
    return httpx.Response(status, headers=headers, json={"error": {"message": message}})


def compute_status(error: Exception) -> int:
    if isinstance(error, UnknownStateError | ConnectionRevokedError):
        return 404

    return 409 if isinstance(error, AccessRequiredError | StaleVersionError) else 400


def compute_refusal(error: Exception) -> str | None:
    if isinstance(error, ConnectionRevokedError):
        return "grant_closed"

    return "access_required" if isinstance(error, AccessRequiredError) else None


class FakeOAuthVault:
    """Holds OAuth grants as the network does, behind the gateway's `/credentials/oauth` routes and the proxy's `/oauth`
    routes, while letting a test inject the faults a real network shows.

    Each requester acts for the human `guest:<requester>`, and every holder counts as work the executor runs.
    """

    def __init__(self) -> None:
        self.received: list[VaultRequest] = []
        self.busy: list[int] = []
        """Answers the next token requests with `busy`, asking to retry after each of these delays in turn."""
        self.racing: list[Scopes] = []
        """Answers the next links with `mint` for these scopes in turn, as when another instance's link became current first."""
        self.held: float = 0
        """Answers this many of the next releases with `open`, as while the relay still holds the work open."""
        self.unreachable = 0
        """Fails this many of the next grant requests, as when the network can't be reached."""
        self.stale_tokens: Body | None = None
        """Stores these tokens, as another instance's refresh would, just before the next refresh stores its own."""
        self.on_revoked: Callable[[str, RevocationNotice], None] = lambda *_: None
        """Tells the executor's live sessions about each grant the vault revokes."""
        self._books: dict[str, GrantBook] = {}
        self._awaiting: dict[tuple[str, str], list[str]] = {}
        """The providers of each holder whose grant the provider lost, whose work waits on its human to connect again."""

    @property
    def paths(self) -> list[str]:
        return [request.path for request in self.received]

    async def store_grant(
        self, provider: str, requester: str, grant: Grant, agent: str = "inbox"
    ) -> None:
        """Stores a grant of `agent`'s as if `requester`'s human had connected, held by each of the grant's holders."""
        book = self._get_book(agent)
        seed = OAuthHolder(requester=requester, id=f"seed-{uuid4()}", provider=provider)
        state = f"{provider}.{uuid4()}"
        account = Account.model_validate(grant.account) if grant.account else None

        await book.store_link(
            LinkAuthorization(
                provider=provider,
                state=state,
                verifier=None,
                scopes=grant.scopes,
                url=f"https://{provider}.example/authorize?state={state}",
                implied_scopes={},
                holder=LinkHolder(requester=requester, id=seed.id, requested={}),
                bound=True,
            )
        )
        await book.consume_link(provider, state)
        await book.store_grant(
            IssuedGrant(
                provider=provider,
                state=state,
                tokens={
                    name: Tokens.model_validate(issued)
                    for name, issued in grant.tokens.items()
                },
                scopes=grant.scopes,
                account=account,
                revoke_on_end=grant.revoke_on_end,
            )
        )

        for holder in grant.holders:
            pinned = OAuthHolder(
                requester=holder["requester"], id=holder["id"], provider=provider
            )
            await book.pin(pinned, account.id if account else "", NO_SCOPES)

        await book.release(seed)

    async def list_accounts(
        self, provider: str, requester: str, agent: str = "inbox"
    ) -> list[Body]:
        """Lists the accounts `requester`'s human connected with `provider` for `agent`, as their wire form."""
        holder = OAuthHolder(requester=requester, id="any", provider=provider)
        accounts = await self._get_book(agent).list_accounts(holder)

        return [account.to_wire() for account in accounts]

    async def answer(self, request: httpx.Request, path: str) -> httpx.Response | None:
        is_api = path.startswith(API_PREFIX)
        if not is_api and not path.startswith(PROXY_PREFIX):
            return None

        name = request.headers.get(AGENT_NAME_HEADER)
        if name is None or "authorization" not in request.headers:
            return fail(401, "Use the agent's API key")

        agent = unquote(name)
        body: Body = (
            dict(request.url.params)
            if request.method == "GET"
            else json.loads(request.content)
        )
        self.received.append(VaultRequest(path, agent, body))

        route = f"{request.method} {path.removeprefix(API_PREFIX if is_api else PROXY_PREFIX)}"
        if (injected := await self._inject_fault(route, agent, body)) is not None:
            return injected

        handle = (API_ROUTES if is_api else PROXY_ROUTES).get(route)
        if handle is None:
            return fail(404, f"No grant route {route}")

        try:
            result = await handle(self._get_book(agent), body)
        except Exception as error:
            return self._answer_error(error, is_api)

        if route == "POST grants/lost":
            self._record_awaiting(body["provider"], result)

        data = to_jsonable_python(result, by_alias=True)

        return httpx.Response(200, json={"data": data} if is_api else data)

    async def _inject_fault(
        self, route: str, agent: str, body: Body
    ) -> httpx.Response | None:
        match route:
            case "POST token" if self.busy:
                return httpx.Response(
                    200, json={"status": "busy", "retryAfterMs": self.busy.pop(0)}
                )
            case "POST authorizations" if self.racing:
                return httpx.Response(
                    200, json={"data": {"status": "mint", "scopes": self.racing.pop(0)}}
                )
            case "POST release" if self.held > 0:
                self.held -= 1

                return httpx.Response(200, json={"status": "open"})
            case "POST grants" if self.unreachable > 0:
                self.unreachable -= 1

                return fail(503, "The vault is unreachable")
            case "POST grants/refreshed" if self.stale_tokens is not None:
                stale = {"default": Tokens.model_validate(self.stale_tokens)}
                self.stale_tokens = None
                await self._get_book(agent).store_refreshed(
                    read_holder(body), body["version"], stale
                )

        return None

    def _answer_error(self, error: Exception, is_api: bool) -> httpx.Response:
        message = describe_error(error)
        if is_api:
            return fail(compute_status(error), message)

        refusal = compute_refusal(error)
        if refusal is None:
            return fail(400, message)

        return fail(403, message, {REFUSAL_HEADER: refusal})

    def _record_awaiting(self, provider: str, closed: ClosedGrant) -> None:
        for holder in closed.holders:
            key = (holder.requester, holder.id)
            self._awaiting[key] = [*self._awaiting.get(key, []), provider]

    def _get_book(self, agent: str) -> GrantBook:
        if agent not in self._books:
            self._books[agent] = GrantBook(
                agent,
                lookup=self._find_work,
                on_revoked=partial(self._notify_revoked, agent),
            )

        return self._books[agent]

    def _find_work(self, holder: ConnectionHolder) -> HeldWork:
        return HeldWork(
            principal=f"guest:{holder.requester}",
            awaiting=self._awaiting.get((holder.requester, holder.id), []),
        )

    def _notify_revoked(self, agent: str, notice: RevocationNotice) -> None:
        self.on_revoked(agent, notice)
