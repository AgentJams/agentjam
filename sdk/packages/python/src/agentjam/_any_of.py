import asyncio
from collections.abc import Callable, Mapping
from dataclasses import dataclass, replace

import httpx

from agentjam._chooser import (
    Chooser,
    ChooserOption,
    answer_chooser,
    construct_chooser_key,
    read_pinned,
    resolve_account,
)
from agentjam._connections import (
    AccountSelector,
    AuthorizeRequest,
    ChoosableConnection,
    ConnectionListener,
    CredentialSource,
    OAuthConnection,
    UnknownStateError,
    construct_account_request,
    find_choosable,
)
from agentjam._errors import AgentJamError, ConnectionRevokedError
from agentjam._events import SourceResponse
from agentjam._models import WireModel
from agentjam._types import Account, ConnectionGrant, ConnectionHolder, SkillConnection
from agentjam._vaults.vault import (
    UNCONNECTED_HOLDER,
    ConnectionEvent,
    ConnectionReady,
    ListedAccount,
)


@dataclass(frozen=True, kw_only=True)
class AnyOfOption:
    """One of the connections an any-of connection offers, with what the human sees for it."""

    connection: OAuthConnection
    """The connection, which no skill declares directly."""
    label: str
    """What the chooser shows for it, such as "Gmail or Google Workspace"."""
    icon: str | None = None
    """An inline `<svg>` drawn beside its buttons on the chooser, which the page includes as is. Defaults to the connection's `icon`."""


class AnyOfCredentials(WireModel):
    """What a task reads through an any-of connection: the option it uses, that option's account, and a token for it."""

    option: str
    """The key of the option the work uses, such as `gmail`."""
    account: Account | None
    """The option's account, if its connection knows it."""
    token: str
    """A current access token for the account."""


class AnyOfAccount(ListedAccount):
    """An account the principal connected through one of an any-of connection's options."""

    option: str
    """The key of the option the account is connected through, such as `outlook`."""


@dataclass(frozen=True, kw_only=True)
class PinnedOption:
    option: str
    connection: OAuthConnection
    account: Account


def read_choosable(option: str, offered: AnyOfOption) -> ChoosableConnection:
    choosable = find_choosable(offered.connection)
    if choosable is None:
        raise AgentJamError(
            f'The "{option}" option of an any-of connection must come from oauth_connection() or a platform preset'
        )

    return choosable


def construct_chooser_option(
    option: str, offered: AnyOfOption, choosable: ChoosableConnection
) -> ChooserOption:
    return ChooserOption(
        option=option,
        provider=offered.connection.provider,
        label=offered.label,
        icon=choosable.icon if offered.icon is None else offered.icon,
        vault=choosable.vault,
    )


def construct_umbrella_event(provider: str, event: ConnectionEvent) -> ConnectionEvent:
    """Re-emits an option's event as the any-of connection's own, naming the option's provider on ready accounts."""
    if isinstance(event, ConnectionReady):
        return replace(event, provider=provider, via=event.via or event.provider)

    return replace(event, provider=provider)


class AnyOfConnection(SkillConnection):
    """A connection to one account of whichever of several providers the human picks, such as Gmail or Outlook.

    `any_of_connections()` builds one.
    """

    def __init__(
        self,
        *,
        provider: str,
        label: str,
        options: Mapping[str, AnyOfOption],
        select: AccountSelector | None,
    ) -> None:
        super().__init__(provider=provider, scopes=[])
        self.label = label
        """What the human picks an account of, such as "email account"."""
        self.options = dict(options)
        """The connections the human picks an account from, keyed by the name `credentials()` reads back."""
        self._select = select
        self._listeners: dict[ConnectionListener, None] = {}

        choosables = {
            option: read_choosable(option, offered)
            for option, offered in options.items()
        }
        first = next(iter(choosables.values()))
        self._chooser = Chooser(
            provider=provider,
            label=label,
            redirect_uri=first.redirect_uri,
            key=construct_chooser_key(first.client_secret),
            options=[
                construct_chooser_option(option, options[option], choosable)
                for option, choosable in choosables.items()
            ],
            emit=self._emit,
        )

        for offered in options.values():
            offered.connection.watch(
                lambda event: self._emit(construct_umbrella_event(provider, event))
            )

    @property
    def revoke_on_end(self) -> bool:
        """Whether a grant is revoked once no task or schedule uses it, which each option decides for its own."""
        return False

    async def authorize(
        self, grant: ConnectionGrant, request: AuthorizeRequest | None = None
    ) -> str | None:
        """Pins `grant` to one of the principal's accounts across every option, or returns where they connect or choose one.

        That's the account `request` or `select` names, else their only account, which a link widens when it lacks
        scopes, else the account chooser.

        Args:
            grant: The task or schedule that needs the account.
            request: What the proposal says about the account to use.
        Returns:
            The URL to connect or choose at, or None once `grant` is pinned to a covering account.
        """
        account_request = construct_account_request(request, self._select)

        return await resolve_account(self._chooser, grant, account_request)

    async def construct_access_url(self, grant: ConnectionGrant) -> str:
        """Returns where the principal changes what the account `grant` is pinned to lets it reach.

        Args:
            grant: The running task that lacks access.
        Returns:
            The URL.
        Raises:
            ConnectionRevokedError: If `grant` isn't pinned to an account.
        """
        pinned = await self._read_option(grant)

        return await pinned.connection.construct_access_url(grant)

    async def respond(self, url: str | httpx.URL) -> SourceResponse | None:
        """Answers a request to the connection's account chooser.

        Args:
            url: The request's URL, absolute or relative to the options' `redirect_uri`.
        Returns:
            The chooser's response, or None when `url` isn't a chooser link.
        """
        return await answer_chooser(
            self._chooser, httpx.URL(self._chooser.redirect_uri).join(url)
        )

    async def callback(self, url: str | httpx.URL) -> ConnectionGrant:
        """Refuses every callback, which reach the options' connections instead, so the callback router tries those.

        Args:
            url: The callback's URL.
        Raises:
            UnknownStateError: Always.
        """
        raise UnknownStateError()

    async def credentials(self, holder: ConnectionHolder) -> AnyOfCredentials:
        """Returns the option, account and a current token `holder` is pinned to.

        Args:
            holder: The task or schedule using the account.
        Returns:
            The option, its account, and a current access token.
        Raises:
            ConnectionRevokedError: Once access is lost.
        """
        pinned = await self._read_option(holder)
        token, account = await asyncio.gather(
            pinned.connection.token(holder), pinned.connection.account(holder)
        )

        return AnyOfCredentials(option=pinned.option, account=account, token=token)

    async def token(self, holder: ConnectionHolder, name: str | None = None) -> str:
        """Returns a current access token for the account `holder` is pinned to.

        Args:
            holder: The task or schedule using the account.
            name: The token's name, for providers that issue several.
        Returns:
            The access token.
        Raises:
            ConnectionRevokedError: Once access is lost.
        """
        pinned = await self._read_option(holder)

        return await pinned.connection.token(holder, name)

    async def account(self, holder: ConnectionHolder) -> Account | None:
        """Returns the account `holder` is pinned to.

        Args:
            holder: The task or schedule using the account.
        Returns:
            The account, if its option's connection knows it.
        Raises:
            ConnectionRevokedError: Once access is lost.
        """
        pinned = await self._read_option(holder)

        return await pinned.connection.account(holder)

    async def accounts(self, grant: ConnectionGrant) -> list[AnyOfAccount]:
        """Lists the accounts the principal of `grant` connected through each option.

        Args:
            grant: A task or schedule of the principal.
        Returns:
            The accounts, option by option.
        """
        listed = await asyncio.gather(
            *(offered.connection.accounts(grant) for offered in self.options.values())
        )

        return [
            AnyOfAccount(account=each.account, covers=each.covers, option=option)
            for option, accounts in zip(self.options, listed, strict=True)
            for each in accounts
        ]

    async def release(self, holder: ConnectionHolder) -> None:
        """Stops `holder` from using whichever option's account it's pinned to.

        Args:
            holder: The task or schedule that ended.
        """
        await asyncio.gather(
            *(offered.connection.release(holder) for offered in self.options.values())
        )

    async def hand_over(
        self, from_holder: ConnectionHolder, to_holder: ConnectionHolder
    ) -> None:
        """Pins `to_holder` to the option and account `from_holder` uses, if any, so it keeps them once `from_holder` is released.

        Args:
            from_holder: The completed task whose account to hand over.
            to_holder: The subscription the task started.
        """
        await asyncio.gather(
            *(
                offered.connection.hand_over(from_holder, to_holder)
                for offered in self.options.values()
            )
        )

    async def revoke(
        self,
        principal: str,
        option: str | None = None,
        *,
        account_id: str | None = None,
    ) -> None:
        """Revokes the principal's account of `option`, or every account of theirs through every option.

        Args:
            principal: The human whose account to disconnect.
            option: The option whose account to disconnect, or every option when left out.
            account_id: The account to disconnect, or every one of the option's when left out.
        Raises:
            AgentJamError: If a provider refuses the revocation.
        """
        revoked = list(self.options) if option is None else [option]

        for each in revoked:
            await self.options[each].connection.revoke(principal, account_id)

    async def list_grants(self) -> list[ConnectionGrant]:
        """Lists the tasks and schedules holding a grant through any option, with the human each acts for.
        Returns:
            The grants.
        Raises:
            AgentJamError: If no agent connected an option yet.
        """
        grants = await asyncio.gather(
            *(offered.connection.list_grants() for offered in self.options.values())
        )

        return [grant for listed in grants for grant in listed]

    def watch(self, listener: ConnectionListener) -> Callable[[], None]:
        """Calls `listener` on every event of every option, as the any-of connection's own.

        Args:
            listener: Called with each event.
        Returns:
            A function that stops calling `listener`.
        """
        self._listeners[listener] = None

        def stop() -> None:
            self._listeners.pop(listener, None)

        return stop

    def _emit(self, event: ConnectionEvent) -> None:
        for listener in list(self._listeners):
            listener(event)

    async def _read_option(self, holder: ConnectionHolder) -> PinnedOption:
        pinned = await read_pinned(self._chooser, holder)
        if pinned is None:
            raise ConnectionRevokedError(self.provider, UNCONNECTED_HOLDER)

        option = pinned.option.option

        return PinnedOption(
            option=option,
            connection=self.options[option].connection,
            account=pinned.account,
        )


def list_leaves(source: CredentialSource) -> list[CredentialSource]:
    """The connections `source` holds its accounts in: its options for an any-of connection, else itself."""
    if isinstance(source, AnyOfConnection):
        return [offered.connection for offered in source.options.values()]

    return [source]


def any_of_connections(
    *,
    provider: str,
    label: str,
    options: Mapping[str, AnyOfOption],
    select: AccountSelector | None = None,
) -> AnyOfConnection:
    """Connects a skill to one account of whichever provider the human picks, such as Gmail or Outlook.

    The relay sees one connection under `provider`, the agent's own chooser lists the human's accounts across every
    option when there are several, and each task or schedule is pinned to the one account it uses.

    Args:
        provider: The provider the skill declares, which every action and notice uses, such as `email`.
        label: What the human picks an account of, such as "email account".
        options: The connections the human picks an account from, keyed by a name the skill reads back, such as `gmail`.
        select: Reads the id or address of the account a proposal uses, or the key of the option it uses, such as its `account` input.
    Returns:
        A connection to list in a skill's `connections`, whose `credentials()` name the option the task uses.
    Raises:
        AgentJamError: If it has fewer than two options, two options share a provider, or an option isn't an `oauth_connection()`.
    """
    providers = {offered.connection.provider for offered in options.values()}

    if len(options) < 2 or len(providers) != len(options):
        raise AgentJamError(
            f"The {provider} any-of connection needs at least two options, each with its own provider"
        )

    if provider in providers:
        raise AgentJamError(
            f"The {provider} any-of connection can't share its provider with one of its options"
        )

    return AnyOfConnection(
        provider=provider, label=label, options=options, select=select
    )
