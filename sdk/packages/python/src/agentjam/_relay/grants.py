from typing import Annotated, Literal, Protocol, TypeAlias, runtime_checkable

from pydantic import Field

from agentjam._models import WireModel
from agentjam._providers import AccountRevocation, Tokens
from agentjam._types import Account, ConnectionGrant, ConnectionHolder

Scopes: TypeAlias = dict[str, list[str]]


class OAuthHolder(ConnectionHolder):
    """A task or schedule's hold on its principal's grant with `provider`."""

    provider: str


class ScopeRequest(WireModel):
    """The scopes a skill asks for, and the scopes each granted scope implies."""

    requested: Scopes
    implied_scopes: Scopes


class ReadyCoverage(WireModel):
    status: Literal["ready"]


class RequiredCoverage(WireModel):
    status: Literal["required"]
    url: str


class MintCoverage(WireModel):
    status: Literal["mint"]
    scopes: Scopes


GrantCoverage: TypeAlias = Annotated[
    ReadyCoverage | RequiredCoverage | MintCoverage, Field(discriminator="status")
]
"""Whether the principal's only grant covers a holder, the shared link it waits on, or the scopes a new link must ask for."""


class GrantedAccount(WireModel):
    """An account the holder's principal connected, with the scopes its grant holds."""

    account: Account
    scopes: Scopes


class ReadyPin(WireModel):
    status: Literal["ready"]


class MintPin(WireModel):
    status: Literal["mint"]
    scopes: Scopes
    login_hint: str | None


class UnknownPin(WireModel):
    status: Literal["unknown"]


PinCoverage: TypeAlias = Annotated[
    ReadyPin | MintPin | UnknownPin, Field(discriminator="status")
]
"""Whether pinning held the holder, needs a link widening the account's grant to `scopes`, or found no such account."""


class LinkHolder(ConnectionHolder):
    requested: Scopes


class LinkAuthorization(WireModel):
    """A consent link the executor minted, which the network keeps until its callback."""

    provider: str
    state: str
    verifier: str | None
    scopes: Scopes
    url: str
    implied_scopes: Scopes
    holder: LinkHolder | None = None
    """The holder that waits on the link, unless it replaces the link of `replaces`."""
    replaces: str | None = None
    """The state of the link whose waiting holders move onto this one, which stays bound when that link was."""
    bound: bool | None = None
    """Set when only `holder` waits on the link, which then never becomes the principal's shared link."""


class LinkedPlacement(WireModel):
    status: Literal["linked"]
    url: str


class MintPlacement(WireModel):
    status: Literal["mint"]
    scopes: Scopes


LinkPlacement: TypeAlias = Annotated[
    LinkedPlacement | MintPlacement, Field(discriminator="status")
]
"""Where the network placed a link: as the current one at `url`, or nowhere, when the scopes it must ask for grew meanwhile."""


class PendingConsumption(WireModel):
    status: Literal["pending"]
    principal: str
    verifier: str | None
    scopes: Scopes


class ExpiredConsumption(WireModel):
    status: Literal["expired"]


class SettledConsumption(WireModel):
    status: Literal["settled"]


class UnknownConsumption(WireModel):
    status: Literal["unknown"]


ConsumedAuthorization: TypeAlias = Annotated[
    PendingConsumption | ExpiredConsumption | SettledConsumption | UnknownConsumption,
    Field(discriminator="status"),
]
"""The authorization a callback's state names, unless it lapsed, its grant was already stored, or it never existed."""


class ReopenedAbandonment(WireModel):
    status: Literal["reopened"]
    url: str


class UnknownAbandonment(WireModel):
    status: Literal["unknown"]


AbandonedAuthorization: TypeAlias = Annotated[
    ReopenedAbandonment | UnknownAbandonment, Field(discriminator="status")
]
"""Whether the link of an abandoned code exchange works again at `url`, or was superseded, expired or settled meanwhile."""


class DeniedAuthorization(WireModel):
    """The holders that waited on a link the human denied, which is none when a newer link replaced it."""

    principal: str
    holders: list[ConnectionHolder]


class IssuedGrant(WireModel):
    """The tokens a code exchange issued, for the network to keep."""

    provider: str
    state: str
    tokens: dict[str, Tokens]
    scopes: Scopes
    account: Account | None
    revoke_on_end: bool
    """Set when the network drops the grant once no task or schedule holds it."""


class GrantRelink(WireModel):
    scopes: Scopes
    replaces: str


class GrantDiscard(WireModel):
    keep_shared: bool


class StoredGrant(WireModel):
    """The holders a code exchange connected, those it left waiting, and what the executor does about the rest."""

    principal: str
    ready: list[ConnectionHolder]
    unready: list[ConnectionHolder]
    relink: GrantRelink | None = None
    """Set when the waiting holders need a new link, which replaces the one of `replaces`."""
    discard: GrantDiscard | None = None
    """Set when the issued tokens connected nothing, so the executor revokes them with the provider."""


class FreshLease(WireModel):
    status: Literal["fresh"]
    access_token: str
    expires_at: int | None = None


class RefreshLease(WireModel):
    status: Literal["refresh"]
    refresh_token: str | None
    version: int
    """Counts the grant's writes, so storing the refresh fails once another write came first."""


class BusyLease(WireModel):
    status: Literal["busy"]
    retry_after_ms: int


TokenLease: TypeAlias = Annotated[
    FreshLease | RefreshLease | BusyLease, Field(discriminator="status")
]
"""A current access token, a lease to refresh it, or how long another instance's lease still holds it."""


class TokenRevocation(WireModel):
    """Tokens the network stopped keeping, which the executor revokes with the provider."""

    tokens: dict[str, Tokens]
    keep_shared: bool
    """Set when another human still connects the same account, so its shared tokens stay."""


class ClosedGrant(WireModel):
    """A grant the network stopped keeping, with the tasks and schedules that held it and its account."""

    principal: str
    holders: list[ConnectionHolder]
    account: Account | None = None


class HeldOpen(WireModel):
    """A release the relay refused while it still holds the holder's work open, which is asked again later."""

    status: Literal["open"]


class ReleasedHolder(WireModel):
    """A holder the network dropped, with the tokens of a grant it stopped keeping, unless the grant lives on."""

    status: Literal["released"]
    revoke: TokenRevocation | None


Release: TypeAlias = Annotated[HeldOpen | ReleasedHolder, Field(discriminator="status")]
"""What releasing a holder did: nothing while the relay still holds its work open, or dropped it."""


class RevokedAccountGrant(WireModel):
    """One account's grant a revocation of every account of the principal ended."""

    revoke: TokenRevocation | None
    holders: list[ConnectionHolder]
    account: Account | None


class RevokedGrant(WireModel):
    """A grant the executor revoked, with the tokens it revokes with the provider unless the grant was already gone."""

    revoke: TokenRevocation | None
    holders: list[ConnectionHolder]
    revoked: list[RevokedAccountGrant] | None = None
    """Every grant revoked, one per account, when a revocation of all the principal's accounts ended several."""


class OAuthChannel(Protocol):
    """Keeps the OAuth grants of an executor's connections on its relay, while the executor runs each provider's flow."""

    async def authorize(
        self, holder: OAuthHolder, scopes: ScopeRequest
    ) -> GrantCoverage: ...

    async def list_accounts(self, holder: OAuthHolder) -> list[GrantedAccount]:
        """Lists the accounts the principal of `holder` connected for its provider."""
        ...

    async def pin(
        self, holder: OAuthHolder, account: str, scopes: ScopeRequest
    ) -> PinCoverage:
        """Holds `holder` on its principal's grant for `account` when it covers the scopes, moving it off any other."""
        ...

    async def store_link(self, link: LinkAuthorization) -> LinkPlacement:
        """Keeps `link` until its callback, unless the scopes it must ask for grew meanwhile."""
        ...

    async def consume_link(
        self, provider: str, state: str
    ) -> ConsumedAuthorization: ...

    async def deny_link(self, provider: str, state: str) -> DeniedAuthorization:
        """Drops the link of `state`, and raises `UnknownStateError` when the network doesn't know it."""
        ...

    async def abandon_link(self, provider: str, state: str) -> AbandonedAuthorization:
        """Hands back the link of `state` once its code exchange failed before the grant was stored."""
        ...

    async def store_grant(self, grant: IssuedGrant) -> StoredGrant:
        """Stores a code exchange's tokens, which a retry with the same `state` may store again."""
        ...

    async def lease_token(self, holder: OAuthHolder, name: str) -> TokenLease: ...

    async def store_refreshed(
        self, holder: OAuthHolder, version: int, tokens: dict[str, Tokens]
    ) -> bool:
        """Stores refreshed tokens, and returns False when another instance stored newer ones first."""
        ...

    async def abandon_lease(self, holder: OAuthHolder, version: int) -> None:
        """Ends the refresh lease of `version` early, so the next token request refreshes again."""
        ...

    async def report_lost(self, holder: OAuthHolder, reason: str) -> ClosedGrant: ...

    async def read_account(self, holder: OAuthHolder) -> Account | None:
        """Raises `ConnectionRevokedError` when `holder` holds no grant."""
        ...

    async def release(self, holder: OAuthHolder) -> Release: ...

    async def revoke(
        self, provider: str, principal: str, account: str | None = None
    ) -> RevokedGrant:
        """Revokes the principal's grant for `account`, or every grant of theirs for the provider when it's left out."""
        ...

    async def revoke_account(
        self, provider: str, revocation: AccountRevocation
    ) -> list[ClosedGrant]: ...

    async def list_holders(self, provider: str) -> list[ConnectionGrant]: ...


@runtime_checkable
class OAuthHoldingChannel(Protocol):
    """A credential channel whose relay may also keep the OAuth grants of connections."""

    @property
    def oauth(self) -> OAuthChannel | None:
        """Keeps the grants of OAuth connections, or None when the relay holds none, so its agents can't run OAuth connections."""
        ...
