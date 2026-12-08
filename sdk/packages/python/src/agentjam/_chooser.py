import asyncio
import hashlib
import hmac
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import assert_never

import httpx

from agentjam._errors import ConnectionRevokedError
from agentjam._events import SourceResponse
from agentjam._pages import (
    Page,
    PageOption,
    construct_html_page,
    construct_redirect,
    construct_success_page,
)
from agentjam._providers import EpochMilliseconds
from agentjam._types import Account, ConnectionGrant, ConnectionHolder
from agentjam._utils import decode_base64url, encode_base64url
from agentjam._vaults.vault import (
    UNNAMED_ACCOUNT,
    BoundLink,
    ConnectionEvent,
    ConnectionReady,
    GrantVault,
    PinnedOutcome,
    Scopes,
    UncoveredOutcome,
    UnknownOutcome,
)

# WARNING: a chooser link lists the principal's addresses to whoever holds it, so it expires with the relay's actions.
CHOOSER_TTL = timedelta(hours=1)

SIGNATURE_SEPARATOR = "~"


@dataclass(frozen=True, kw_only=True)
class ChooserOption:
    """A connection whose accounts the chooser offers, such as an any-of connection's Gmail option."""

    option: str
    """The option's key, such as `gmail`, or the provider of a plain connection."""
    provider: str
    """The provider of the option's connection, such as `google`."""
    label: str
    """What the human sees, such as "Gmail or Google Workspace"."""
    icon: str | None = None
    """The inline `<svg>` drawn beside the option's buttons, such as its provider's logo."""
    vault: GrantVault


@dataclass(frozen=True, kw_only=True)
class Chooser:
    """How a connection picks the account a holder uses, and serves the chooser when the human must pick it."""

    provider: str
    """The provider the connection is declared under, which leads every chooser link's state."""
    label: str
    """What the human sees for an account of any option, such as "email account"."""
    redirect_uri: str
    key: bytes
    """The key that signs chooser links, so a link only opens the chooser of the holder it was minted for."""
    options: list[ChooserOption]
    emit: Callable[[ConnectionEvent], None]


@dataclass(frozen=True, kw_only=True)
class AccountRequest:
    """What picking a holder's account starts from: an account the proposal names, or a holder to share one with."""

    hint: str | None = None
    """An account's id or address, or an any-of option's key, such as a proposal's `account` input."""
    pin_to: ConnectionHolder | None = None
    """A holder of the same principal whose account the holder uses too."""


@dataclass(frozen=True, kw_only=True)
class Choice:
    """An account of one of the chooser's options."""

    option: ChooserOption
    account: Account


@dataclass(frozen=True, kw_only=True)
class ListedChoice(Choice):
    covers: bool


@dataclass(frozen=True)
class SettledPin:
    """A pin that held, or that waits on `url` to widen its account's grant first."""

    url: str | None


class ChooserClaims(ConnectionGrant):
    expires_at: EpochMilliseconds
    hint: str | None = None
    """The proposal's hint, which narrows the chooser to the option it names or suggests the address it names."""


@dataclass(frozen=True, kw_only=True)
class ChooserHint:
    """What a chooser link's hint asks of its page: only the option it names, or connecting the address it names."""

    narrowed: ChooserOption | None = None
    address: str | None = None


def construct_chooser_key(client_secret: str) -> bytes:
    """Derives the key that signs a connection's chooser links from its client secret."""
    return hmac.new(
        client_secret.encode(), b"agentjam account chooser", hashlib.sha256
    ).digest()


def compute_signature(key: bytes, body: str) -> str:
    return encode_base64url(hmac.new(key, body.encode(), hashlib.sha256).digest())


def is_chooser_state(chooser: Chooser, state: str) -> bool:
    """Whether `state` opens this chooser, rather than another connection's or answering a provider's consent."""
    return state.startswith(f"{chooser.provider}.") and SIGNATURE_SEPARATOR in state


def mint_chooser_link(
    chooser: Chooser, grant: ConnectionGrant, hint: str | None = None
) -> str:
    claims = ChooserClaims(
        requester=grant.requester,
        id=grant.id,
        principal=grant.principal,
        expires_at=datetime.now(UTC) + CHOOSER_TTL,
        hint=hint,
    )
    encoded = encode_base64url(claims.model_dump_json(exclude_none=True).encode())
    body = f"{chooser.provider}.{encoded}"
    signature = compute_signature(chooser.key, body)
    url = httpx.URL(chooser.redirect_uri).copy_set_param(
        "state", f"{body}{SIGNATURE_SEPARATOR}{signature}"
    )

    return str(url)


def read_claims(chooser: Chooser, state: str) -> ChooserClaims | None:
    body, _, signature = state.partition(SIGNATURE_SEPARATOR)
    expected = compute_signature(chooser.key, body)
    if not hmac.compare_digest(signature.encode(), expected.encode()):
        return None

    encoded = body.rpartition(".")[2]
    claims = ChooserClaims.model_validate_json(decode_base64url(encoded))

    return claims if claims.expires_at > datetime.now(UTC) else None


def find_named_option(chooser: Chooser, hint: str | None) -> ChooserOption | None:
    """Finds the any-of option `hint` names by its key, such as `outlook`, which a plain connection has none of."""
    if len(chooser.options) < 2 or hint is None:
        return None

    return next(
        (each for each in chooser.options if each.option.lower() == hint.lower()), None
    )


def read_hint(chooser: Chooser, hint: str | None) -> ChooserHint:
    narrowed = find_named_option(chooser, hint)

    return ChooserHint(narrowed=narrowed) if narrowed else ChooserHint(address=hint)


async def read_pinned(chooser: Chooser, holder: ConnectionHolder) -> Choice | None:
    """Finds the option and account `holder` is pinned to, if it's pinned to any."""
    for option in chooser.options:
        try:
            account = await option.vault.read_account(holder)
        except ConnectionRevokedError:
            continue

        return Choice(option=option, account=account or UNNAMED_ACCOUNT)

    return None


async def list_choices(chooser: Chooser, grant: ConnectionGrant) -> list[ListedChoice]:
    listed = await asyncio.gather(
        *(option.vault.list_accounts(grant) for option in chooser.options)
    )

    return [
        ListedChoice(option=option, account=each.account, covers=each.covers)
        for option, accounts in zip(chooser.options, listed, strict=True)
        for each in accounts
    ]


def is_named(choice: Choice, hint: str) -> bool:
    name = choice.account.name

    return choice.account.id == hint or (
        name is not None and name.lower() == hint.lower()
    )


def construct_bound_link(scopes: Scopes, account: Account) -> BoundLink:
    return BoundLink(scopes=scopes, login_hint=account.name)


async def pin_choice(choice: Choice, grant: ConnectionGrant) -> SettledPin | None:
    """Pins `grant` to the chosen account, returning the link that widens its grant first when it lacks scopes."""
    outcome = await choice.option.vault.pin(grant, choice.account.id)

    match outcome:
        case PinnedOutcome():
            return SettledPin(None)

        case UncoveredOutcome():
            link = construct_bound_link(outcome.scopes, outcome.account)

            return SettledPin(await choice.option.vault.bind(grant, link))

        case UnknownOutcome():
            return None

        case _:
            assert_never(outcome)


async def resolve_option_account(
    chooser: Chooser,
    grant: ConnectionGrant,
    option: ChooserOption,
    listed: list[ListedChoice],
) -> str | None:
    """Pins `grant` to the human's only account of `option`, or links to its consent or to a chooser narrowed to it."""
    offered = [choice for choice in listed if choice.option == option]
    if len(offered) > 1:
        return mint_chooser_link(chooser, grant, option.option)

    return await option.vault.authorize(
        grant, offered[0].account.name if offered else None
    )


async def resolve_account(
    chooser: Chooser, grant: ConnectionGrant, request: AccountRequest
) -> str | None:
    """Pins `grant` to the account its human would pick, or returns where they connect or choose one.

    That's the account `request` names or shares, else the only account of the any-of option it names, else their
    only account, else a consent link when a plain connection has none, else the chooser.
    """
    shared = (
        await read_pinned(chooser, request.pin_to)
        if request.pin_to is not None
        else None
    )
    kept = await pin_choice(shared, grant) if shared is not None else None
    if kept is not None:
        return kept.url

    plain = chooser.options[0] if len(chooser.options) == 1 else None
    listed = await list_choices(chooser, grant)

    if (hint := request.hint) is not None:
        named = next((choice for choice in listed if is_named(choice, hint)), None)
        settled = await pin_choice(named, grant) if named is not None else None
        if settled is not None:
            return settled.url

        if (option := find_named_option(chooser, hint)) is not None:
            return await resolve_option_account(chooser, grant, option, listed)

        if plain is not None:
            return await plain.vault.bind(grant, BoundLink(login_hint=hint))

        return mint_chooser_link(chooser, grant, hint)

    if not listed and plain is not None:
        return await plain.vault.authorize(grant)

    if len(listed) == 1:
        only = listed[0]

        return await only.option.vault.authorize(grant, only.account.name)

    return mint_chooser_link(chooser, grant)


def compute_article(label: str) -> str:
    return "an" if label.lower().startswith(("a", "e", "i", "o", "u")) else "a"


def compute_connect_text(
    option: ChooserOption, shown: list[ListedChoice], address: str | None
) -> str:
    """Describes connecting an account of `option`, naming the address the proposal suggests if any."""
    if address is not None:
        return f"Connect {address}"

    connected = any(choice.option == option for choice in shown)
    article = "another" if connected else compute_article(option.label)

    return f"Connect {article} {option.label} account"


def construct_chooser_page(
    chooser: Chooser, state: str, listed: list[ListedChoice], hint: ChooserHint
) -> SourceResponse:
    def link_to(params: dict[str, str]) -> str:
        url = httpx.URL(chooser.redirect_uri).copy_merge_params(
            {"state": state, **params}
        )

        return str(url)

    def list_account(choice: ListedChoice) -> PageOption:
        label = choice.option.label

        return PageOption(
            url=link_to({"option": choice.option.option, "account": choice.account.id}),
            text=choice.account.name or choice.account.id,
            caption=label if choice.covers else f"{label} (asks for more access)",
            icon=choice.option.icon,
        )

    offered = [hint.narrowed] if hint.narrowed else chooser.options
    shown = [choice for choice in listed if choice.option in offered]

    accounts = [list_account(choice) for choice in shown]
    connects = [
        PageOption(
            url=link_to({"option": option.option, "connect": "1"}),
            text=compute_connect_text(option, shown, hint.address),
            caption=option.label if hint.address is not None else None,
            icon=option.icon,
        )
        for option in offered
    ]
    label = f"{hint.narrowed.label} account" if hint.narrowed else chooser.label

    return construct_html_page(
        200,
        Page(
            title=f"Choose the {label} this task uses",
            options=[*connects, *accounts]
            if hint.address is not None
            else [*accounts, *connects],
        ),
    )


async def pick_account(
    chooser: Chooser, option: ChooserOption, grant: ConnectionGrant, account_id: str
) -> SourceResponse | None:
    """Pins `grant` to the account the human picked, or sends them to widen its grant, telling watchers once it's pinned."""
    outcome = await option.vault.pin(grant, account_id)

    match outcome:
        case PinnedOutcome():
            account = outcome.account
            via = option.provider if option.provider != chooser.provider else None
            chooser.emit(
                ConnectionReady(
                    provider=chooser.provider, grant=grant, account=account, via=via
                )
            )

            name = f" {account.name}" if account.name is not None else ""

            return construct_success_page(
                f"Your {option.label} account{name} is connected, so you can close this tab."
            )

        case UncoveredOutcome():
            link = construct_bound_link(outcome.scopes, outcome.account)

            return construct_redirect(await option.vault.bind(grant, link))

        case UnknownOutcome():
            return None

        case _:
            assert_never(outcome)


async def answer_chooser(chooser: Chooser, url: httpx.URL) -> SourceResponse | None:
    """Answers a request to a chooser link, or returns None when `url` isn't one.

    It serves the page listing the principal's accounts, a pick of one, which pins the holder, or a request to
    connect another, which redirects to that option's consent page.
    """
    query = url.params
    state = query.get("state", "")
    if not is_chooser_state(chooser, state):
        return None

    claims = read_claims(chooser, state)
    if claims is None:
        return construct_html_page(
            400,
            Page(
                title="This link expired",
                description="Ask for a new link to choose the account this task uses.",
            ),
        )

    grant = ConnectionGrant(
        requester=claims.requester, id=claims.id, principal=claims.principal
    )
    hint = read_hint(chooser, claims.hint)

    if await read_pinned(chooser, grant) is not None:
        return construct_success_page(
            "This task already uses an account, so you can close this tab."
        )

    option = next(
        (
            offered
            for offered in chooser.options
            if offered.option == query.get("option")
        ),
        None,
    )
    account_id = query.get("account")
    picked = (
        await pick_account(chooser, option, grant, account_id)
        if option is not None and account_id is not None
        else None
    )
    if picked is not None:
        return picked

    if option is not None and "connect" in query:
        link = BoundLink(login_hint=hint.address)

        return construct_redirect(await option.vault.bind(grant, link))

    return construct_chooser_page(
        chooser, state, await list_choices(chooser, grant), hint
    )
