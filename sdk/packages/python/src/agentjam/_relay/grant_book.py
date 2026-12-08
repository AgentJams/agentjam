import asyncio
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from functools import reduce
from typing import TypeVar

from agentjam._errors import AccessRequiredError, AgentJamError, ConnectionRevokedError
from agentjam._providers import AccountRevocation, Tokens, format_epoch_milliseconds
from agentjam._relay.grants import (
    AbandonedAuthorization,
    BusyLease,
    ClosedGrant,
    ConsumedAuthorization,
    DeniedAuthorization,
    ExpiredConsumption,
    FreshLease,
    GrantCoverage,
    GrantDiscard,
    GrantedAccount,
    GrantRelink,
    IssuedGrant,
    LinkAuthorization,
    LinkedPlacement,
    LinkHolder,
    LinkPlacement,
    MintCoverage,
    MintPin,
    MintPlacement,
    OAuthHolder,
    PendingConsumption,
    PinCoverage,
    ReadyCoverage,
    ReadyPin,
    RefreshLease,
    ReleasedHolder,
    ReopenedAbandonment,
    RequiredCoverage,
    RevokedAccountGrant,
    RevokedGrant,
    ScopeRequest,
    SettledConsumption,
    StoredGrant,
    TokenLease,
    TokenRevocation,
    UnknownAbandonment,
    UnknownConsumption,
    UnknownPin,
)
from agentjam._types import Account, ConnectionGrant, ConnectionHolder
from agentjam._vaults.vault import (
    UNCONNECTED_HOLDER,
    UNNAMED_ACCOUNT,
    Scopes,
    UnknownStateError,
    covers_scopes,
    get_account_id,
    is_same_holder,
    union_scopes,
)

AUTHORIZATION_TTL = timedelta(hours=1)

EXCHANGE_WAIT = timedelta(seconds=10)

EXCHANGE_POLL = 0.02

EXPIRY_SKEW = timedelta(seconds=60)

REFRESH_LEASE = timedelta(seconds=30)

REFRESH_POLL_MS = 20


@dataclass(frozen=True, kw_only=True)
class HeldWork:
    """The human a task or schedule serves, and the providers whose own action it waits on its human to take."""

    principal: str
    awaiting: list[str] = field(default_factory=list)


@dataclass(frozen=True, kw_only=True)
class RevocationNotice:
    """What the executor's live sessions hear once a grant some of its work held is revoked."""

    provider: str
    principal: str
    reason: str
    holders: list[ConnectionHolder]


Held = TypeVar("Held", bound=ConnectionHolder)

HolderLookup = Callable[[ConnectionHolder], HeldWork | None]
"""Finds the work behind a holder, or None when the executor runs no such task or schedule."""


@dataclass(eq=False, kw_only=True)
class Owner:
    provider: str
    principal: str


# Invariant: a principal has at most one current link per provider, which holders join until it settles, and any
# number of bound links, which are never current and only their own holder waits on.
@dataclass(eq=False, kw_only=True)
class Link(Owner):
    state: str
    verifier: str | None
    scopes: Scopes
    implied_scopes: Scopes
    url: str
    waiting: list[LinkHolder]
    current: bool
    bound: bool
    expires_at: datetime
    consumed_at: datetime | None = None
    settled_at: datetime | None = None


# Invariant: a principal has at most one grant per account of each provider, and a holder holds at most one grant of
# each provider.
@dataclass(eq=False, kw_only=True)
class Grant(Owner):
    account: Account | None
    tokens: dict[str, Tokens] = field(default_factory=dict)
    scopes: Scopes = field(default_factory=dict)
    holders: list[ConnectionHolder] = field(default_factory=list)
    version: int = 0
    retain_idle: bool = False
    leased_until: datetime | None = None


def compute_now() -> datetime:
    return datetime.now(UTC)


def construct_holder(holder: ConnectionHolder) -> ConnectionHolder:
    return ConnectionHolder(requester=holder.requester, id=holder.id)


def is_owned_by(owned: Owner, owner: Owner) -> bool:
    return (owned.provider, owned.principal) == (owner.provider, owner.principal)


def add_holders(
    holders: list[ConnectionHolder], added: Iterable[ConnectionHolder]
) -> list[ConnectionHolder]:
    new = [
        construct_holder(holder)
        for holder in added
        if not any(is_same_holder(held, holder) for held in holders)
    ]

    return [*holders, *new]


def remove_holders(
    holders: Sequence[Held], removed: Sequence[ConnectionHolder]
) -> list[Held]:
    return [
        holder
        for holder in holders
        if not any(is_same_holder(each, holder) for each in removed)
    ]


def merge_waiting(kept: list[LinkHolder], added: list[LinkHolder]) -> list[LinkHolder]:
    return [*remove_holders(kept, added), *added]


def merge_tokens(
    kept: dict[str, Tokens], added: dict[str, Tokens]
) -> dict[str, Tokens]:
    def keep_refresh(name: str, token: Tokens) -> Tokens:
        previous = kept.get(name)
        refresh_token = token.refresh_token or (
            previous.refresh_token if previous else None
        )

        return token.model_copy(update={"refresh_token": refresh_token})

    return {
        name: keep_refresh(name, token) for name, token in {**kept, **added}.items()
    }


def is_fresh(token: Tokens, now: datetime) -> bool:
    return token.expires_at is None or token.expires_at - EXPIRY_SKEW > now


def union_all(scopes: Iterable[Scopes]) -> Scopes:
    return reduce(union_scopes, scopes, {})


class GrantBook:
    """Keeps an executor's OAuth grants in memory, as the AgentJam network keeps them, while it runs its providers' flows.

    It serves as the executor's `OAuthChannel` on a `MemoryRelay`, so every session of the executor shares its grants.
    """

    def __init__(
        self,
        executor: str,
        *,
        lookup: HolderLookup,
        on_revoked: Callable[[RevocationNotice], None],
    ) -> None:
        """Creates an empty book.

        Args:
            executor: The agent whose grants the book keeps.
            lookup: Finds the human each of the executor's tasks and schedules serves.
            on_revoked: Tells the executor's live sessions about a grant revoked while its work held it.
        """
        self._executor = executor
        self._lookup = lookup
        self._on_revoked = on_revoked
        self._links: dict[tuple[str, str], Link] = {}
        self._grants: list[Grant] = []
        self._inherited: dict[tuple[str, str], str] = {}
        """The principal of each subscription a completed task handed its grants to, which the relay knows no chain of."""

    def hand_over(
        self, from_holder: ConnectionHolder, to_holder: ConnectionHolder
    ) -> None:
        """Lets `to_holder` hold every grant `from_holder` holds, as a subscription keeps its task's accounts."""
        for grant in self._grants:
            if any(is_same_holder(held, from_holder) for held in grant.holders):
                grant.holders = add_holders(grant.holders, [to_holder])
                self._inherited[(to_holder.requester, to_holder.id)] = grant.principal

    async def authorize(
        self, holder: OAuthHolder, scopes: ScopeRequest
    ) -> GrantCoverage:
        owner = self._get_owner(holder)
        owned = self._list_owned(owner)
        solo = owned[0] if len(owned) == 1 else None
        if solo and covers_scopes(solo.scopes, scopes.requested, scopes.implied_scopes):
            self._pin_holders(solo, [holder])

            return ReadyCoverage(status="ready")

        link = self._find_pending(owner)
        if link and covers_scopes(link.scopes, scopes.requested, scopes.implied_scopes):
            waiting = LinkHolder(
                requester=holder.requester, id=holder.id, requested=scopes.requested
            )
            link.waiting = merge_waiting(link.waiting, [waiting])

            return RequiredCoverage(status="required", url=link.url)

        wanted = [
            solo.scopes if solo else {},
            link.scopes if link else {},
            scopes.requested,
        ]

        return MintCoverage(status="mint", scopes=union_all(wanted))

    async def list_accounts(self, holder: OAuthHolder) -> list[GrantedAccount]:
        return [
            GrantedAccount(
                account=grant.account or UNNAMED_ACCOUNT, scopes=grant.scopes
            )
            for grant in self._list_owned(self._get_owner(holder))
        ]

    async def pin(
        self, holder: OAuthHolder, account: str, scopes: ScopeRequest
    ) -> PinCoverage:
        grant = self._find_account_grant(self._get_owner(holder), account)
        if grant is None:
            return UnknownPin(status="unknown")

        if not covers_scopes(grant.scopes, scopes.requested, scopes.implied_scopes):
            return MintPin(
                status="mint",
                scopes=union_scopes(grant.scopes, scopes.requested),
                login_hint=grant.account.name if grant.account else None,
            )

        self._pin_holders(grant, [holder])

        return ReadyPin(status="ready")

    async def store_link(self, link: LinkAuthorization) -> LinkPlacement:
        """Keeps a link as the principal's current one, or as a bound one, unless it asks for less than its holders need."""
        holder = link.holder
        principal = (
            self._get_owner(
                OAuthHolder(
                    requester=holder.requester, id=holder.id, provider=link.provider
                )
            ).principal
            if holder
            else self._find_link_principal(link.provider, link.replaces)
        )
        bound = bool(link.bound)
        draft = Link(
            provider=link.provider,
            principal=principal,
            state=link.state,
            verifier=link.verifier,
            scopes=link.scopes,
            implied_scopes=link.implied_scopes,
            url=link.url,
            waiting=[holder] if holder else [],
            current=not bound,
            bound=bound,
            expires_at=compute_now() + AUTHORIZATION_TTL,
        )

        placed = (
            self._place_bound(draft, link.replaces)
            if bound
            else self._place_current(draft)
        )
        unready = [
            waiting
            for waiting in placed.waiting
            if not covers_scopes(placed.scopes, waiting.requested, link.implied_scopes)
        ]
        if not unready:
            return LinkedPlacement(status="linked", url=placed.url)

        wanted = [placed.scopes, *(waiting.requested for waiting in unready)]

        return MintPlacement(status="mint", scopes=union_all(wanted))

    async def consume_link(self, provider: str, state: str) -> ConsumedAuthorization:
        """Consumes a link once, while a callback racing another's exchange of it waits for that exchange to finish."""
        key = (provider, state)
        while True:
            link = self._links.get(key)
            if link is None:
                return UnknownConsumption(status="unknown")

            now = compute_now()
            if link.expires_at <= now:
                del self._links[key]

                return (
                    ExpiredConsumption(status="expired")
                    if link.consumed_at is None
                    else UnknownConsumption(status="unknown")
                )

            if link.settled_at is not None:
                return SettledConsumption(status="settled")

            if link.consumed_at is None:
                link.consumed_at = now

                return PendingConsumption(
                    status="pending",
                    principal=link.principal,
                    verifier=link.verifier,
                    scopes=link.scopes,
                )

            if now >= link.consumed_at + EXCHANGE_WAIT:
                return UnknownConsumption(status="unknown")

            await asyncio.sleep(EXCHANGE_POLL)

    async def deny_link(self, provider: str, state: str) -> DeniedAuthorization:
        link = self._find_live(provider, state)
        if link is None:
            raise UnknownStateError()

        holders = (
            [construct_holder(holder) for holder in link.waiting]
            if link.current or link.bound
            else []
        )
        link.current = False
        link.waiting = []

        return DeniedAuthorization(principal=link.principal, holders=holders)

    async def abandon_link(self, provider: str, state: str) -> AbandonedAuthorization:
        link = self._find_live(provider, state)
        is_reopenable = (
            link is not None
            and (link.current or link.bound)
            and link.consumed_at is not None
            and link.settled_at is None
        )
        if link is None or not is_reopenable:
            return UnknownAbandonment(status="unknown")

        link.consumed_at = None

        return ReopenedAbandonment(status="reopened", url=link.url)

    async def store_grant(self, issued: IssuedGrant) -> StoredGrant:
        """Stores a consumed link's tokens in the grant of their account, holding every waiting holder they cover.

        Holders still waiting on a current or bound link get a replacement link, while tokens no holder needs, for an
        account with no grant and kept only while held, are discarded.
        """
        link = self._find_live(issued.provider, issued.state)
        if link is None or link.consumed_at is None or link.settled_at is not None:
            raise AgentJamError(f"No consumed {issued.provider} consent link matches")

        owner = Owner(provider=issued.provider, principal=link.principal)
        live = self._find_account_grant(owner, get_account_id(issued.account))
        granted = {**(live.scopes if live else {}), **issued.scopes}
        is_open = link.current or link.bound
        pending = self._find_pending(owner)
        waiting = link.waiting if is_open else (pending.waiting if pending else [])
        ready = [
            holder
            for holder in waiting
            if covers_scopes(granted, holder.requested, link.implied_scopes)
        ]
        unready = remove_holders(waiting, ready)
        link.settled_at = compute_now()

        relinked = [granted, *(holder.requested for holder in unready)]
        outcome = StoredGrant(
            principal=link.principal,
            ready=[construct_holder(holder) for holder in ready],
            unready=[construct_holder(holder) for holder in unready],
            relink=GrantRelink(scopes=union_all(relinked), replaces=issued.state)
            if is_open and unready
            else None,
        )

        if live is None and issued.revoke_on_end and not ready:
            keep_shared = self._is_account_shared(owner, issued.account)

            return outcome.model_copy(
                update={"discard": GrantDiscard(keep_shared=keep_shared)}
            )

        stored = live or self._create_grant(owner, issued.account)
        stored.tokens = merge_tokens(stored.tokens, issued.tokens)
        stored.scopes = {**stored.scopes, **issued.scopes}
        stored.account = issued.account
        stored.retain_idle = not issued.revoke_on_end
        stored.version += 1
        stored.leased_until = None
        self._pin_holders(stored, ready)

        for settled in (link, self._find_pending(owner)):
            if settled is not None:
                settled.waiting = remove_holders(settled.waiting, ready)

        return outcome

    async def lease_token(self, holder: OAuthHolder, name: str) -> TokenLease:
        grant = self._find_held(holder)
        if grant is None:
            raise self._construct_missing_error(holder)

        token = grant.tokens.get(name)
        if token is None:
            raise AgentJamError(
                f'The {holder.provider} grant has no token named "{name}"'
            )

        now = compute_now()
        if is_fresh(token, now):
            expires_at = token.expires_at

            return FreshLease(
                status="fresh",
                access_token=token.access_token,
                expires_at=format_epoch_milliseconds(expires_at)
                if expires_at
                else None,
            )

        if grant.leased_until is not None and grant.leased_until > now:
            return BusyLease(status="busy", retry_after_ms=REFRESH_POLL_MS)

        grant.leased_until = now + REFRESH_LEASE

        return RefreshLease(
            status="refresh", refresh_token=token.refresh_token, version=grant.version
        )

    async def store_refreshed(
        self, holder: OAuthHolder, version: int, tokens: dict[str, Tokens]
    ) -> bool:
        grant = self._require_held(holder)
        if grant.version != version:
            return False

        grant.tokens = merge_tokens(grant.tokens, tokens)
        grant.version += 1
        grant.leased_until = None

        return True

    async def abandon_lease(self, holder: OAuthHolder, version: int) -> None:
        grant = self._require_held(holder)
        if grant.version == version:
            grant.leased_until = None

    async def report_lost(self, holder: OAuthHolder, reason: str) -> ClosedGrant:
        principal = self._get_owner(holder).principal
        grant = self._find_held(holder)
        if grant is None:
            return ClosedGrant(principal=principal, holders=[])

        self._grants.remove(grant)

        return ClosedGrant(
            principal=principal, holders=grant.holders, account=grant.account
        )

    async def read_account(self, holder: OAuthHolder) -> Account | None:
        grant = self._find_held(holder)
        if grant is None:
            raise self._construct_missing_error(holder)

        return grant.account

    async def release(self, holder: OAuthHolder) -> ReleasedHolder:
        grant = self._find_held(holder)
        if grant is None:
            return ReleasedHolder(status="released", revoke=None)

        grant.holders = remove_holders(grant.holders, [holder])
        if grant.holders or grant.retain_idle:
            return ReleasedHolder(status="released", revoke=None)

        self._grants.remove(grant)
        keep_shared = self._is_account_shared(grant, grant.account)

        return ReleasedHolder(
            status="released",
            revoke=TokenRevocation(tokens=grant.tokens, keep_shared=keep_shared),
        )

    async def revoke(
        self, provider: str, principal: str, account: str | None = None
    ) -> RevokedGrant:
        owner = Owner(provider=provider, principal=principal)
        grants = (
            self._list_owned(owner)
            if account is None
            else [
                grant for grant in [self._find_account_grant(owner, account)] if grant
            ]
        )

        revoked: list[RevokedAccountGrant] = []
        for grant in grants:
            self._close_grant(grant, f"{self._executor} revoked its {provider} access")
            keep_shared = self._is_account_shared(grant, grant.account)
            revoke = TokenRevocation(tokens=grant.tokens, keep_shared=keep_shared)
            revoked.append(
                RevokedAccountGrant(
                    revoke=revoke, holders=grant.holders, account=grant.account
                )
            )

        first = revoked[0] if revoked else None

        return RevokedGrant(
            revoke=first.revoke if first else None,
            holders=first.holders if first else [],
            revoked=revoked,
        )

    async def revoke_account(
        self, provider: str, revocation: AccountRevocation
    ) -> list[ClosedGrant]:
        revoked = [
            grant
            for grant in self._grants
            if grant.provider == provider
            and grant.account is not None
            and grant.account.id == revocation.id
            and (
                revocation.subject is None
                or grant.account.subject == revocation.subject
            )
        ]

        for grant in revoked:
            self._close_grant(grant, revocation.reason)

        return [
            ClosedGrant(
                principal=grant.principal, holders=grant.holders, account=grant.account
            )
            for grant in revoked
        ]

    async def list_holders(self, provider: str) -> list[ConnectionGrant]:
        return [
            ConnectionGrant(
                requester=holder.requester, id=holder.id, principal=grant.principal
            )
            for grant in self._grants
            if grant.provider == provider
            for holder in grant.holders
        ]

    def _find_work(self, holder: ConnectionHolder) -> HeldWork | None:
        if work := self._lookup(holder):
            return work

        principal = self._inherited.get((holder.requester, holder.id))

        return None if principal is None else HeldWork(principal=principal)

    def _get_owner(self, holder: OAuthHolder) -> Owner:
        work = self._find_work(holder)
        if work is None:
            raise AgentJamError(
                f"{self._executor} executes no task or schedule {holder.id} for {holder.requester}"
            )

        return Owner(provider=holder.provider, principal=work.principal)

    def _find_link_principal(self, provider: str, replaces: str | None) -> str:
        replaced = None if replaces is None else self._links.get((provider, replaces))
        if replaced is None:
            raise AgentJamError(
                "A consent link needs a holder waiting on it or a link it replaces"
            )

        return replaced.principal

    def _place_current(self, draft: Link) -> Link:
        """Joins the pending current link when it asks for enough, or else replaces it, carrying over its waiting holders."""
        pending = self._find_pending(draft)
        if pending and covers_scopes(
            pending.scopes, draft.scopes, draft.implied_scopes
        ):
            pending.waiting = merge_waiting(pending.waiting, draft.waiting)

            return pending

        retired = next(
            (
                link
                for link in self._links.values()
                if link.current and is_owned_by(link, draft)
            ),
            None,
        )
        if retired is not None:
            retired.current = False
            draft.waiting = merge_waiting(retired.waiting, draft.waiting)
            retired.waiting = []

        self._links[(draft.provider, draft.state)] = draft

        return draft

    def _place_bound(self, draft: Link, replaces: str | None) -> Link:
        """Keeps a link only its own holder waits on, which a link replacing a bound one inherits."""
        replaced = (
            None if replaces is None else self._links.get((draft.provider, replaces))
        )
        if not draft.waiting and replaced and replaced.bound:
            draft.waiting = (
                replaced.waiting if replaced.principal == draft.principal else []
            )

        if len(draft.waiting) != 1:
            raise AgentJamError(
                "A bound consent link needs the one holder it's minted for"
            )

        self._links[(draft.provider, draft.state)] = draft

        return draft

    def _find_live(self, provider: str, state: str) -> Link | None:
        link = self._links.get((provider, state))

        return link if link is not None and link.expires_at > compute_now() else None

    def _find_pending(self, owner: Owner) -> Link | None:
        now = compute_now()

        return next(
            (
                link
                for link in self._links.values()
                if link.current
                and link.settled_at is None
                and link.expires_at > now
                and is_owned_by(link, owner)
            ),
            None,
        )

    def _list_owned(self, owner: Owner) -> list[Grant]:
        return [grant for grant in self._grants if is_owned_by(grant, owner)]

    def _find_account_grant(self, owner: Owner, account: str) -> Grant | None:
        return next(
            (
                grant
                for grant in self._list_owned(owner)
                if get_account_id(grant.account) == account
            ),
            None,
        )

    def _find_held(self, holder: OAuthHolder) -> Grant | None:
        return next(
            (
                grant
                for grant in self._grants
                if grant.provider == holder.provider
                and any(is_same_holder(held, holder) for held in grant.holders)
            ),
            None,
        )

    def _require_held(self, holder: OAuthHolder) -> Grant:
        grant = self._find_held(holder)
        if grant is None:
            raise AgentJamError(f"{holder.id} holds no {holder.provider} grant")

        return grant

    def _create_grant(self, owner: Owner, account: Account | None) -> Grant:
        grant = Grant(
            provider=owner.provider, principal=owner.principal, account=account
        )
        self._grants.append(grant)

        return grant

    def _pin_holders(self, grant: Grant, holders: Sequence[ConnectionHolder]) -> None:
        """Holds `holders` on `grant`, moving each off whichever other grant of the principal's it held."""
        for other in self._list_owned(grant):
            if other is not grant:
                other.holders = remove_holders(other.holders, holders)

        grant.holders = add_holders(grant.holders, holders)

    def _is_account_shared(self, owner: Owner, account: Account | None) -> bool:
        """Whether another of the executor's principals still connects `account`, so its shared tokens stay."""
        if account is None:
            return False

        return any(
            grant.provider == owner.provider
            and grant.account is not None
            and grant.account.id == account.id
            for grant in self._grants
        )

    def _close_grant(self, grant: Grant, reason: str) -> None:
        self._grants.remove(grant)
        if not grant.holders:
            return

        self._on_revoked(
            RevocationNotice(
                provider=grant.provider,
                principal=grant.principal,
                reason=reason,
                holders=grant.holders,
            )
        )

    def _construct_missing_error(self, holder: OAuthHolder) -> AgentJamError:
        work = self._find_work(holder)
        if work is not None and holder.provider in work.awaiting:
            return AccessRequiredError(
                holder.provider,
                f"{holder.id} waits on its human to connect {holder.provider} again",
            )

        return ConnectionRevokedError(holder.provider, UNCONNECTED_HOLDER)
