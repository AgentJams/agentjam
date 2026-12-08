import asyncio
import contextlib
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import TypeVar, assert_never

from agentjam._errors import (
    AccessRequiredError,
    AgentJamError,
    AlreadyConnectedError,
    ConnectionRevokedError,
)
from agentjam._providers import AccountRevocation, TokenResponse
from agentjam._relay.grants import (
    BusyLease,
    ExpiredConsumption,
    FreshLease,
    HeldOpen,
    IssuedGrant,
    LinkAuthorization,
    LinkedPlacement,
    LinkHolder,
    MintCoverage,
    MintPin,
    MintPlacement,
    OAuthChannel,
    OAuthHolder,
    PendingConsumption,
    ReadyCoverage,
    ReadyPin,
    RefreshLease,
    ReleasedHolder,
    ReopenedAbandonment,
    RequiredCoverage,
    RevokedAccountGrant,
    ScopeRequest,
    SettledConsumption,
    TokenRevocation,
    UnknownAbandonment,
    UnknownConsumption,
    UnknownPin,
)
from agentjam._types import Account, ConnectionGrant, ConnectionHolder
from agentjam._vaults.vault import (
    EXPIRED_AUTHORIZATION,
    LOST_GRANT,
    MISSING_REFRESH_TOKEN,
    BoundLink,
    ConnectionEvent,
    ConnectionRevoked,
    ListedAccount,
    LostGrantError,
    PendingAuthorization,
    PinnedOutcome,
    PinOutcome,
    Relink,
    Scopes,
    SettledGrant,
    UncoveredOutcome,
    UnknownOutcome,
    UnknownStateError,
    VaultHooks,
    VaultSettings,
    construct_grant,
    covers_scopes,
    is_same_holder,
    list_requesters,
)

LEASE_WAIT_SECONDS = 30
"""How long a token request waits on another instance's refresh before giving up."""

REVOCATION_DELAYS = (0.25, 1.0, 4.0)
"""How many seconds to wait before each retry of a revocation with the provider, once the network no longer holds the tokens."""

GRANT_DELAYS = (0.25, 1.0)
"""How many seconds to wait before each retry of storing a code exchange's tokens, while the human waits on the callback."""

FIRST_RELEASE_DELAY = 0.25
"""How many seconds to wait before asking again to release a holder whose work the relay still holds open, doubling up to the cap."""

MAX_RELEASE_DELAY = 60

DUPLICATE_WINDOW = 60
"""How many seconds a reported revocation waits for its duplicate, from the network's notice or this instance's own request."""


T = TypeVar("T")


async def retry_request(
    request: Callable[[], Awaitable[T]], delays: tuple[float, ...]
) -> T:
    for delay in delays:
        with contextlib.suppress(Exception):
            return await request()

        await asyncio.sleep(delay)

    return await request()


@dataclass(frozen=True, kw_only=True)
class Revocation:
    """A grant the network stopped keeping, the tasks and schedules that held it, and its account if known."""

    principal: str
    reason: str
    holders: list[ConnectionHolder]
    account: Account | None = None

    def compute_key(self) -> tuple[str, tuple[tuple[str, str], ...]]:
        """Returns what a duplicate report of the revocation shares with it, whatever its reason."""
        holders = sorted((holder.requester, holder.id) for holder in self.holders)

        return self.principal, tuple(holders)


@dataclass(frozen=True, kw_only=True)
class VaultLink:
    """What an OAuth connection reaches through the agent that serves it."""

    channel: Callable[[], OAuthChannel]
    announce: Callable[[Revocation], Awaitable[None]]
    """Tells the requesters whose work held a grant the executor revoked, so the relay ends that work."""
    require_again: Callable[[Revocation], Awaitable[list[ConnectionHolder]]]
    """Asks the human to connect again for each holder of a grant the provider stopped honoring, returning the holders whose work can't wait."""


class VaultBinding:
    """Points an OAuth connection at its relay's grants through the one agent that serves it."""

    def __init__(self, provider: str, emit: Callable[[ConnectionEvent], None]) -> None:
        self._provider = provider
        self._emit = emit
        self._agent: str | None = None
        self._link: VaultLink | None = None
        self._reported: dict[
            tuple[str, tuple[tuple[str, str], ...]], asyncio.TimerHandle
        ] = {}

    def bind(self, agent: str, link: VaultLink) -> None:
        if self._agent is not None and self._agent != agent:
            raise AgentJamError(
                f"The {self._provider} connection already serves {self._agent}, so give {agent} its own connection"
            )

        self._agent = agent
        self._link = link

    def unbind(self, agent: str) -> None:
        if self._agent != agent:
            return

        self._agent = None
        self._link = None

    def is_bound(self) -> bool:
        return self._link is not None

    def reach(self) -> VaultLink:
        if self._link is None:
            raise AgentJamError(
                f"The {self._provider} connection serves no agent yet, so connect an agent that declares it before using it"
            )

        return self._link

    def receive_revocation(self, revocation: Revocation) -> None:
        """Tells watchers about a revocation once, whether this instance's own request or the network's notice reports it first."""
        key = revocation.compute_key()
        if (duplicate := self._reported.pop(key, None)) is not None:
            duplicate.cancel()
            return

        self._reported[key] = asyncio.get_running_loop().call_later(
            DUPLICATE_WINDOW, self._reported.pop, key, None
        )
        self._emit(
            ConnectionRevoked(
                provider=self._provider,
                principal=revocation.principal,
                requesters=list_requesters(revocation.holders),
                holders=revocation.holders,
                account=revocation.account,
                reason=revocation.reason,
            )
        )


class RemoteGrantVault:
    """Keeps an OAuth connection's grants on the executor's relay, which serializes every instance's changes.

    The executor still runs the provider's flow, and revokes with the provider whatever tokens the relay hands back.
    """

    def __init__(
        self, settings: VaultSettings, hooks: VaultHooks, binding: VaultBinding
    ) -> None:
        self._settings = settings
        self._hooks = hooks
        self._binding = binding
        self._provider = settings.provider
        # Invariant: holds each state whose grant request went out but never succeeded,
        # since the network may have settled its link anyway.
        self._settling: set[str] = set()

    async def list_accounts(self, grant: ConnectionGrant) -> list[ListedAccount]:
        accounts = await self._channel.list_accounts(self._construct_holder(grant))
        requested, implied = self._settings.requested, self._settings.implied_scopes

        return [
            ListedAccount(
                account=granted.account,
                covers=covers_scopes(granted.scopes, requested, implied),
            )
            for granted in accounts
        ]

    async def pin(self, grant: ConnectionGrant, account_id: str) -> PinOutcome:
        coverage = await self._channel.pin(
            self._construct_holder(grant), account_id, self._construct_request()
        )

        match coverage:
            case ReadyPin():
                account = await self.read_account(grant)

                return PinnedOutcome(account=account or Account(id=account_id))

            case MintPin():
                account = Account(id=account_id, name=coverage.login_hint)

                return UncoveredOutcome(account=account, scopes=coverage.scopes)

            case UnknownPin():
                return UnknownOutcome()

            case _:
                assert_never(coverage)

    async def authorize(
        self, grant: ConnectionGrant, login_hint: str | None = None
    ) -> str | None:
        coverage = await self._channel.authorize(
            self._construct_holder(grant), self._construct_request()
        )

        match coverage:
            case ReadyCoverage():
                return None

            case RequiredCoverage():
                return coverage.url

            case MintCoverage():
                return await self._store_link(
                    coverage.scopes,
                    holder=self._construct_waiting(grant),
                    login_hint=login_hint,
                )

            case _:
                assert_never(coverage)

    async def link(self, grant: ConnectionGrant, login_hint: str | None = None) -> str:
        coverage = await self._channel.authorize(
            self._construct_holder(grant), self._construct_request()
        )
        if isinstance(coverage, RequiredCoverage):
            return coverage.url

        scopes = (
            coverage.scopes
            if isinstance(coverage, MintCoverage)
            else self._settings.requested
        )

        return await self._store_link(
            scopes, holder=self._construct_waiting(grant), login_hint=login_hint
        )

    async def bind(self, grant: ConnectionGrant, link: BoundLink) -> str:
        scopes = link.scopes if link.scopes is not None else self._settings.requested

        return await self._store_link(
            scopes,
            holder=self._construct_waiting(grant),
            bound=True,
            login_hint=link.login_hint,
        )

    async def consume(self, state: str) -> PendingAuthorization:
        consumed = await self._channel.consume_link(self._provider, state)

        match consumed:
            case PendingConsumption():
                return PendingAuthorization(
                    principal=consumed.principal,
                    verifier=consumed.verifier,
                    scopes=consumed.scopes,
                )

            case ExpiredConsumption():
                raise AgentJamError(EXPIRED_AUTHORIZATION)

            case SettledConsumption():
                raise AlreadyConnectedError(self._provider)

            case UnknownConsumption():
                raise UnknownStateError()

            case _:
                assert_never(consumed)

    async def deny(self, state: str) -> list[ConnectionGrant]:
        denied = await self._channel.deny_link(self._provider, state)

        return [construct_grant(holder, denied.principal) for holder in denied.holders]

    async def store_grant(
        self, state: str, body: TokenResponse, granted: Scopes
    ) -> SettledGrant:
        parsed = await self._hooks.parse_tokens(body)
        issued = IssuedGrant(
            provider=self._provider,
            state=state,
            tokens=parsed.tokens,
            scopes=granted,
            account=parsed.account,
            revoke_on_end=self._settings.revoke_on_end,
        )

        self._settling.add(state)
        stored = await retry_request(
            lambda: self._channel.store_grant(issued), GRANT_DELAYS
        )
        self._settling.discard(state)

        ready = [construct_grant(holder, stored.principal) for holder in stored.ready]

        if stored.discard is not None:
            await self._revoke_tokens(
                TokenRevocation(
                    tokens=parsed.tokens, keep_shared=stored.discard.keep_shared
                )
            )

        if stored.relink is None:
            return SettledGrant(ready=ready, account=parsed.account)

        url = await self._store_link(
            stored.relink.scopes,
            replaces=stored.relink.replaces,
            login_hint=parsed.account.name if parsed.account is not None else None,
        )
        unready = [
            construct_grant(holder, stored.principal) for holder in stored.unready
        ]

        return SettledGrant(
            ready=ready,
            account=parsed.account,
            relink=Relink(url=url, grants=unready),
        )

    async def reopen_link(self, state: str) -> Relink | None:
        """Hands the link back for the human to retry at, which the proposals waiting on it already hold."""
        if state in self._settling:
            self._settling.discard(state)
            return None

        abandoned = await self._channel.abandon_link(self._provider, state)

        match abandoned:
            case ReopenedAbandonment():
                return Relink(url=abandoned.url, grants=[])

            case UnknownAbandonment():
                return None

            case _:
                assert_never(abandoned)

    async def read_token(self, holder: ConnectionHolder, name: str) -> str:
        deadline = time.monotonic() + LEASE_WAIT_SECONDS

        while True:
            lease = await self._channel.lease_token(
                self._construct_holder(holder), name
            )

            match lease:
                case FreshLease():
                    return lease.access_token

                case RefreshLease():
                    access_token = await self._refresh(holder, name, lease)
                    if access_token is not None:
                        return access_token

                case BusyLease():
                    await self._wait_out_lease(lease.retry_after_ms / 1000, deadline)

                case _:
                    assert_never(lease)

    async def read_account(self, holder: ConnectionHolder) -> Account | None:
        return await self._channel.read_account(self._construct_holder(holder))

    async def release(self, holder: ConnectionHolder) -> None:
        delay = FIRST_RELEASE_DELAY

        while True:
            released = await self._channel.release(self._construct_holder(holder))

            match released:
                case ReleasedHolder():
                    await self._revoke_tokens(released.revoke)
                    return

                case HeldOpen():
                    await asyncio.sleep(delay)
                    if not self._binding.is_bound():
                        return

                    delay = min(delay * 2, MAX_RELEASE_DELAY)

                case _:
                    assert_never(released)

    async def hand_over(
        self, from_holder: ConnectionHolder, to_holder: ConnectionHolder
    ) -> None:
        """Does nothing, since the relay itself moves a completed task's grant to the subscription the task starts."""

    async def revoke(self, principal: str, account_id: str | None = None) -> None:
        revoked = await self._channel.revoke(self._provider, principal, account_id)
        grants = (
            revoked.revoked
            if revoked.revoked is not None
            else [
                RevokedAccountGrant(
                    revoke=revoked.revoke, holders=revoked.holders, account=None
                )
            ]
        )

        for grant in grants:
            if grant.revoke is None:
                continue

            await self._close(
                Revocation(
                    principal=principal,
                    reason="The executor removed the connection",
                    holders=grant.holders,
                    account=grant.account,
                )
            )
            await self._revoke_tokens(grant.revoke)

    async def revoke_account(self, revocation: AccountRevocation) -> None:
        revoked = await self._channel.revoke_account(self._provider, revocation)

        await asyncio.gather(
            *(
                self._close(
                    Revocation(
                        principal=closed.principal,
                        reason=revocation.reason,
                        holders=closed.holders,
                        account=closed.account,
                    )
                )
                for closed in revoked
            )
        )

    async def list_grants(self) -> list[ConnectionGrant]:
        return await self._channel.list_holders(self._provider)

    @property
    def _channel(self) -> OAuthChannel:
        return self._binding.reach().channel()

    def _construct_holder(self, holder: ConnectionHolder) -> OAuthHolder:
        return OAuthHolder(
            requester=holder.requester, id=holder.id, provider=self._provider
        )

    def _construct_waiting(self, holder: ConnectionHolder) -> LinkHolder:
        return LinkHolder(
            requester=holder.requester,
            id=holder.id,
            requested=self._settings.requested,
        )

    def _construct_request(self) -> ScopeRequest:
        return ScopeRequest(
            requested=self._settings.requested,
            implied_scopes=self._settings.implied_scopes,
        )

    async def _store_link(
        self,
        scopes: Scopes,
        *,
        holder: LinkHolder | None = None,
        replaces: str | None = None,
        bound: bool = False,
        login_hint: str | None = None,
    ) -> str:
        """Stores a link for `scopes`, minting it again for wider scopes while another instance's link wins the race."""
        minted = self._hooks.mint_link(scopes, login_hint, bound)
        placed = await self._channel.store_link(
            LinkAuthorization(
                provider=self._provider,
                state=minted.state,
                verifier=minted.verifier,
                scopes=scopes,
                url=minted.url,
                implied_scopes=self._settings.implied_scopes,
                holder=holder,
                replaces=replaces,
                bound=bound or None,
            )
        )

        match placed:
            case LinkedPlacement():
                return placed.url

            case MintPlacement():
                return await self._store_link(
                    placed.scopes,
                    holder=holder,
                    replaces=replaces,
                    bound=bound,
                    login_hint=login_hint,
                )

            case _:
                assert_never(placed)

    async def _refresh(
        self, holder: ConnectionHolder, name: str, lease: RefreshLease
    ) -> str | None:
        """Refreshes under the lease, and returns None when another instance stored newer tokens first."""
        if lease.refresh_token is None:
            raise await self._lose(holder, MISSING_REFRESH_TOKEN)

        try:
            refreshed = await self._hooks.refresh_tokens(name, lease.refresh_token)
        except LostGrantError:
            raise await self._lose(holder, LOST_GRANT) from None
        except Exception:
            # WARNING: the refresh's own failure is what the caller needs, and an unabandoned lease lapses anyway.
            with contextlib.suppress(Exception):
                await self._channel.abandon_lease(
                    self._construct_holder(holder), lease.version
                )
            raise

        stored = await self._channel.store_refreshed(
            self._construct_holder(holder), lease.version, refreshed.tokens
        )

        return refreshed.access_token if stored else None

    async def _wait_out_lease(self, retry_after: float, deadline: float) -> None:
        if time.monotonic() + retry_after > deadline:
            raise AgentJamError(
                f"Another instance is still refreshing the {self._provider} token"
            )

        await asyncio.sleep(retry_after)

    async def _lose(
        self, holder: ConnectionHolder, reason: str
    ) -> ConnectionRevokedError | AccessRequiredError:
        """Reports the grant `holder` uses as lost, unless another instance already did, asking the human to connect it again for the work that held it."""
        lost = await self._channel.report_lost(self._construct_holder(holder), reason)
        ended = await self._binding.reach().require_again(
            Revocation(principal=lost.principal, reason=reason, holders=lost.holders)
        )

        if ended:
            await self._close(
                Revocation(
                    principal=lost.principal,
                    reason=reason,
                    holders=ended,
                    account=lost.account,
                )
            )

        if any(is_same_holder(held, holder) for held in ended):
            return ConnectionRevokedError(self._provider, reason)

        return AccessRequiredError(self._provider, reason)

    async def _close(self, revocation: Revocation) -> None:
        """Tells watchers and the requesters whose work held it about a grant the network stopped keeping at this instance's request."""
        self._binding.receive_revocation(revocation)
        if revocation.holders:
            await self._binding.reach().announce(revocation)

    async def _revoke_tokens(self, revocation: TokenRevocation | None) -> None:
        if revocation is None:
            return

        await retry_request(
            lambda: self._hooks.revoke_tokens(
                revocation.tokens, keep_shared=revocation.keep_shared
            ),
            REVOCATION_DELAYS,
        )
