from collections.abc import Callable, Iterable
from dataclasses import dataclass
from typing import Literal, Protocol, TypeAlias

from agentjam._errors import AgentJamError
from agentjam._models import WireModel
from agentjam._providers import AccountRevocation, ParsedTokens, TokenResponse, Tokens
from agentjam._types import Account, ConnectionGrant, ConnectionHolder

Scopes: TypeAlias = dict[str, list[str]]

LOST_GRANT = "The human revoked access, or the grant expired"

MISSING_REFRESH_TOKEN = (
    "The access token expired, and the provider issued no refresh token"
)

UNCONNECTED_HOLDER = "The account isn't connected for this task"

EXPIRED_AUTHORIZATION = (
    "The authorization expired, so the human must start over from a new link"
)


class ListedAccount(WireModel):
    """An account a human connected, and whether its grant covers every scope the connection asks for."""

    account: Account
    """The account, whose `id` is empty when the provider doesn't name accounts."""
    covers: bool
    """Whether the account's grant covers the connection's scopes, so a task can use it without consenting again."""


@dataclass(frozen=True, kw_only=True)
class ConnectionReady:
    """An account with `provider` that became connected for the proposal `grant`."""

    provider: str
    grant: ConnectionGrant
    account: Account | None = None
    """The account the proposal is pinned to, if the provider names it."""
    via: str | None = None
    """The provider of the option the account connected through, when `provider` is an any-of connection's."""
    type: Literal["ready"] = "ready"


@dataclass(frozen=True, kw_only=True)
class ConnectionRequired:
    """A consent that granted fewer scopes than the proposal needs, which the human retries at the new link `url`."""

    provider: str
    grant: ConnectionGrant
    url: str
    reason: str
    """What the human must do at `url`."""
    type: Literal["required"] = "required"


@dataclass(frozen=True, kw_only=True)
class ConnectionDenied:
    """An authorization the human denied for the proposal `grant`."""

    provider: str
    grant: ConnectionGrant
    reason: str
    type: Literal["denied"] = "denied"


@dataclass(frozen=True, kw_only=True)
class ConnectionRevoked:
    """A human's account with `provider` that stopped being connected."""

    provider: str
    principal: str
    requesters: list[str]
    """The agents whose tasks and schedules used the account."""
    holders: list[ConnectionHolder]
    """The tasks and schedules pinned to the account, which are the only work its revocation ends."""
    reason: str
    account: Account | None = None
    """The account that stopped being connected, if the provider names it."""
    type: Literal["revoked"] = "revoked"


ConnectionEvent: TypeAlias = (
    ConnectionReady | ConnectionRequired | ConnectionDenied | ConnectionRevoked
)
"""A proposal whose account became connected or was denied, or a human's account that stopped being connected."""

ConnectionListener: TypeAlias = Callable[[ConnectionEvent], None]


class UnknownStateError(AgentJamError):
    """Raised when an OAuth callback's `state` names no authorization the connection is waiting on."""

    def __init__(self) -> None:
        super().__init__("The OAuth callback answers no pending authorization")


class LostGrantError(AgentJamError):
    """Raised when the provider reports that the grant behind a refresh token is gone."""


@dataclass(frozen=True, kw_only=True)
class VaultSettings:
    """What an OAuth connection asks of whichever vault holds its grants."""

    provider: str
    requested: Scopes
    implied_scopes: Scopes
    revoke_on_end: bool


@dataclass(frozen=True, kw_only=True)
class MintedLink:
    """A consent link with the provider, along with the state and PKCE verifier its callback answers with."""

    state: str
    verifier: str | None
    url: str


@dataclass(frozen=True, kw_only=True)
class RefreshedTokens:
    """The tokens a refresh issued, merged into those it refreshed, and the access token it was for."""

    tokens: dict[str, Tokens]
    access_token: str


class VaultHooks(Protocol):
    """How a vault runs the provider's side of the flow, which the connection's profile and client decide."""

    def mint_link(
        self, scopes: Scopes, login_hint: str | None = None, bound: bool = False
    ) -> MintedLink:
        """Mints a consent link, which suggests `login_hint` when given and lets the human pick an account when `bound` to one holder."""
        ...

    async def parse_tokens(
        self, body: TokenResponse, previous: dict[str, Tokens] | None = None
    ) -> ParsedTokens:
        """Reads a code exchange's tokens, asking the provider for the account when the response doesn't name it."""
        ...

    async def refresh_tokens(
        self,
        name: str,
        refresh_token: str,
        previous: dict[str, Tokens] | None = None,
    ) -> RefreshedTokens:
        """Raises `LostGrantError` once the provider no longer honors `refresh_token`."""
        ...

    async def revoke_tokens(
        self, tokens: dict[str, Tokens], *, keep_shared: bool
    ) -> None: ...

    def emit(self, event: ConnectionEvent) -> None: ...


@dataclass(frozen=True, kw_only=True)
class PendingAuthorization:
    """An authorization the callback of its link consumed."""

    principal: str
    verifier: str | None
    """The PKCE verifier, unless the provider's profile doesn't use PKCE."""
    scopes: Scopes
    holder: ConnectionHolder | None = None
    """The only proposal a bound link connects, unless the link is the principal's shared one."""


@dataclass(frozen=True, kw_only=True)
class PinnedOutcome:
    """A proposal pinning held on the account."""

    account: Account
    status: Literal["pinned"] = "pinned"


@dataclass(frozen=True, kw_only=True)
class UncoveredOutcome:
    """A proposal whose account's grant lacks scopes, so the human widens it before pinning holds."""

    account: Account
    scopes: Scopes
    """The scopes a link widening the account's grant asks for."""
    status: Literal["uncovered"] = "uncovered"


@dataclass(frozen=True, kw_only=True)
class UnknownOutcome:
    """A pin to an account the principal never connected."""

    status: Literal["unknown"] = "unknown"


PinOutcome: TypeAlias = PinnedOutcome | UncoveredOutcome | UnknownOutcome
"""Whether pinning a proposal to an account held it, needs the human to widen that account's grant, or found no such account."""


@dataclass(frozen=True, kw_only=True)
class BoundLink:
    """What a link only one proposal waits on asks for, and the account it suggests."""

    scopes: Scopes | None = None
    login_hint: str | None = None


@dataclass(frozen=True, kw_only=True)
class Relink:
    """A link the human consents at again, and the proposals to tell about it."""

    url: str
    grants: list[ConnectionGrant]


@dataclass(frozen=True, kw_only=True)
class SettledGrant:
    """The proposals a code exchange connected, and those that must consent again at `relink`."""

    ready: list[ConnectionGrant]
    account: Account | None = None
    """The account the ready proposals are pinned to, if the provider names it."""
    relink: Relink | None = None


class GrantVault(Protocol):
    """Keeps an OAuth connection's grants, links and pending authorizations on the executor's relay."""

    async def list_accounts(self, grant: ConnectionGrant) -> list[ListedAccount]:
        """Lists the accounts the principal of `grant` connected, with whether each covers the connection."""
        ...

    async def pin(self, grant: ConnectionGrant, account_id: str) -> PinOutcome:
        """Pins `grant` to the principal's account `account_id` when its grant covers the connection, moving it off any other account."""
        ...

    async def authorize(
        self, grant: ConnectionGrant, login_hint: str | None = None
    ) -> str | None:
        """Pins `grant` to the principal's account when they have only one and it covers the connection.

        Otherwise it puts `grant` on their shared link, which widens that one account's grant when they have one.
        """
        ...

    async def link(self, grant: ConnectionGrant, login_hint: str | None = None) -> str:
        """Puts `grant` on the principal's shared link, which connects every proposal waiting on it to whichever account the human picks."""
        ...

    async def bind(self, grant: ConnectionGrant, link: BoundLink) -> str:
        """Mints a link only `grant` waits on, which pins it to whichever account the human connects there."""
        ...

    async def consume(self, state: str) -> PendingAuthorization: ...

    async def deny(self, state: str) -> list[ConnectionGrant]:
        """Drops the link `state` belongs to, returning the proposals that waited on it."""
        ...

    async def store_grant(
        self, state: str, body: TokenResponse, granted: Scopes
    ) -> SettledGrant: ...

    async def reopen_link(self, state: str) -> Relink | None:
        """Lets the human retry once connecting at the link of `state` failed, returning where unless they no longer can."""
        ...

    async def read_token(self, holder: ConnectionHolder, name: str) -> str: ...

    async def read_account(self, holder: ConnectionHolder) -> Account | None: ...

    async def release(self, holder: ConnectionHolder) -> None: ...

    async def hand_over(
        self, from_holder: ConnectionHolder, to_holder: ConnectionHolder
    ) -> None:
        """Pins `to_holder` to the account `from_holder` is pinned to, if any, so it keeps it once `from_holder` is released."""
        ...

    async def revoke(self, principal: str, account_id: str | None = None) -> None:
        """Revokes the principal's account `account_id`, or every account of theirs when it's left out."""
        ...

    async def revoke_account(self, revocation: AccountRevocation) -> None: ...

    async def list_grants(self) -> list[ConnectionGrant]: ...


UNNAMED_ACCOUNT = Account(id="")
"""The account a grant stands for when its provider doesn't name accounts, so each human keeps one such grant."""


def construct_grant(holder: ConnectionHolder, principal: str) -> ConnectionGrant:
    return ConnectionGrant(
        requester=holder.requester, id=holder.id, principal=principal
    )


def list_requesters(holders: Iterable[ConnectionHolder]) -> list[str]:
    return list(dict.fromkeys(holder.requester for holder in holders))


def get_account_id(account: Account | None) -> str:
    return account.id if account is not None else ""


def is_same_holder(first: ConnectionHolder, second: ConnectionHolder) -> bool:
    return first.requester == second.requester and first.id == second.id


def union(first: list[str], second: list[str]) -> list[str]:
    return list(dict.fromkeys([*first, *second]))


def union_scopes(first: Scopes, second: Scopes) -> Scopes:
    return {
        token: union(first.get(token, []), second.get(token, []))
        for token in union(list(first), list(second))
    }


def covers_scopes(granted: Scopes, wanted: Scopes, implied: Scopes) -> bool:
    """Whether `granted` holds every scope of `wanted`, counting the scopes each granted scope implies."""

    def compute_held(token: str) -> set[str]:
        return {
            each
            for scope in granted.get(token, [])
            for each in (scope, *implied.get(scope, []))
        }

    return all(set(needed) <= compute_held(token) for token, needed in wanted.items())
