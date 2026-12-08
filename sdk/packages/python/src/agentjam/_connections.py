import asyncio
import contextlib
import hashlib
import secrets
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Any, Protocol, TypeAlias, runtime_checkable

import httpx

from agentjam._backoff import BackoffTiming, compute_backoff
from agentjam._chooser import (
    AccountRequest,
    Chooser,
    ChooserOption,
    answer_chooser,
    construct_chooser_key,
    resolve_account,
)
from agentjam._errors import AgentJamError, ConnectionFailedError, describe_error
from agentjam._events import SourceResponse
from agentjam._models import WireModel
from agentjam._providers import (
    DEFAULT_TOKEN,
    AccountRevocation,
    OAuthClient,
    OAuthEndpoints,
    OAuthProfile,
    ParsedTokens,
    TokenError,
    TokenResponse,
    Tokens,
    construct_standard_profile,
    post_form,
)
from agentjam._signals import Signal, guard
from agentjam._types import Account, ConnectionScopes, SkillConnection
from agentjam._types import ConnectionGrant as ConnectionGrant
from agentjam._types import ConnectionHolder as ConnectionHolder
from agentjam._utils import encode_base64url, encode_json
from agentjam._vaults.remote import (
    RemoteGrantVault,
    Revocation,
    VaultBinding,
    VaultLink,
)
from agentjam._vaults.vault import ConnectionDenied as ConnectionDenied
from agentjam._vaults.vault import ConnectionEvent as ConnectionEvent
from agentjam._vaults.vault import ConnectionListener as ConnectionListener
from agentjam._vaults.vault import ConnectionReady as ConnectionReady
from agentjam._vaults.vault import ConnectionRequired as ConnectionRequired
from agentjam._vaults.vault import ConnectionRevoked as ConnectionRevoked
from agentjam._vaults.vault import (
    GrantVault,
    ListedAccount,
    LostGrantError,
    MintedLink,
    PendingAuthorization,
    RefreshedTokens,
    Relink,
    SettledGrant,
    VaultSettings,
)
from agentjam._vaults.vault import UnknownStateError as UnknownStateError

Scopes: TypeAlias = dict[str, list[str]]

HolderEvent: TypeAlias = ConnectionReady | ConnectionRequired | ConnectionDenied
"""A connection event about the one proposal its `grant` names."""


class AuthorizeRequest(WireModel):
    """What a source knows about the proposal it authorizes, which decides the account the proposal's work uses."""

    input: Any = None
    """The proposal's input, which the connection's `select` reads an account from."""
    account: str | None = None
    """The id or address of the account to use, which overrides the one `select` reads."""
    pin_to: ConnectionHolder | None = None
    """Another task or schedule of the same human whose account to use, such as the task that set up a background job."""


class AccountSelection(WireModel):
    """What a connection's `select` reads the account to use from."""

    input: Any
    """The proposal's input."""


AccountSelector: TypeAlias = Callable[[AccountSelection], str | None]
"""Reads the id or address of the account a proposal uses, such as its `account` input, which skips the chooser."""


@runtime_checkable
class CredentialSource(Protocol):
    """Gives an executor access to a human's accounts with `provider`, each task or schedule pinned to one of them.

    Each human can connect several accounts, which every agent's tasks for that human can share. `oauth_connection()`
    builds one, and a credential vault can implement it instead, subclassing `SkillConnection` so skills can list it.
    Its optional capabilities are `AccountReadingSource`, `AccountRevokingSource`, `AccessLinkingSource`,
    `HandingOverSource` and `GrantListingSource`.
    """

    provider: str
    scopes: ConnectionScopes

    @property
    def revoke_on_end(self) -> bool:
        """Whether the source revokes a grant once no task or schedule uses it."""
        ...

    async def authorize(
        self, grant: ConnectionGrant, request: AuthorizeRequest | None = None
    ) -> str | None:
        """Pins `grant` to one of the principal's accounts, or returns where they connect or choose one.

        That's the account `request` names, else their only account that covers the scopes, else a chooser or a
        consent link.

        Args:
            grant: The task or schedule that needs the account.
            request: What the proposal says about the account to use.

        Returns:
            The URL to connect or choose at, or None once `grant` is pinned to a covering account.
        """
        ...

    async def token(self, holder: ConnectionHolder, name: str | None = None) -> str:
        """Returns a current access token for `holder`.

        Args:
            holder: The task or schedule using the account.
            name: The token's name, for providers that issue several.

        Returns:
            The access token.

        Raises:
            ConnectionRevokedError: Once access is lost.
        """
        ...

    async def release(self, holder: ConnectionHolder) -> None:
        """Stops `holder` from using the principal's account once its task or schedule ended.

        Args:
            holder: The task or schedule that ended.
        """
        ...

    def watch(self, listener: ConnectionListener) -> Callable[[], None]:
        """Calls `listener` on every connection event.

        Args:
            listener: Called with each event.

        Returns:
            A function that stops calling `listener`.
        """
        ...


@runtime_checkable
class AccountReadingSource(Protocol):
    """A credential source that knows which account each holder uses."""

    async def account(self, holder: ConnectionHolder) -> Account | None:
        """Returns the account `holder` uses.

        Args:
            holder: The task or schedule using the account.

        Returns:
            The account, if the source knows it.

        Raises:
            ConnectionRevokedError: Once access is lost.
        """
        ...


@runtime_checkable
class AccountRevokingSource(Protocol):
    """A credential source that can end every grant of an account the provider already revoked."""

    async def revoke_account(self, revocation: AccountRevocation) -> None:
        """Ends every grant of the account that `revocation` names, without calling the provider.

        Args:
            revocation: The account, and why its access ended.
        """
        ...


@runtime_checkable
class AccessLinkingSource(Protocol):
    """A credential source that links to where a human changes what their account lets a task reach."""

    async def construct_access_url(self, grant: ConnectionGrant) -> str:
        """Returns where the principal changes what their account lets `grant` reach, such as which repositories.

        Args:
            grant: The running task that lacks access.

        Returns:
            The URL.
        """
        ...


@runtime_checkable
class HandingOverSource(Protocol):
    """A credential source that can let the subscription a completed task starts keep the task's account."""

    async def hand_over(
        self, from_holder: ConnectionHolder, to_holder: ConnectionHolder
    ) -> None:
        """Pins `to_holder` to the account `from_holder` uses, if any, so it keeps it once `from_holder` is released.

        Args:
            from_holder: The completed task whose account to hand over.
            to_holder: The subscription the task started.
        """
        ...


@runtime_checkable
class GrantListingSource(Protocol):
    """A credential source that lists the tasks and schedules holding its grants."""

    async def list_grants(self) -> list[ConnectionGrant]:
        """Lists the tasks and schedules holding a grant, with the human each acts for.

        Returns:
            The grants.
        Raises:
            AgentJamError: If the source can't list its grants.
        """
        ...


@dataclass(frozen=True, kw_only=True)
class ChoosableConnection:
    """What an any-of connection needs of each option to pick and pin its accounts, and the pages need to name it."""

    vault: GrantVault
    redirect_uri: str
    client_secret: str
    label: str
    icon: str | None


def find_binding(source: CredentialSource) -> VaultBinding | None:
    return source._binding if isinstance(source, OAuthConnection) else None


def find_choosable(source: CredentialSource) -> ChoosableConnection | None:
    """The vault and client settings of `source`, when `oauth_connection()` built it."""
    if not isinstance(source, OAuthConnection):
        return None

    return ChoosableConnection(
        vault=source._vault,
        redirect_uri=source._redirect_uri,
        client_secret=source._client.client_secret,
        label=source._label,
        icon=source._icon,
    )


def construct_account_request(
    request: AuthorizeRequest | None, select: AccountSelector | None
) -> AccountRequest:
    """Reads the account a proposal names, from `request` itself or else through the connection's `select`."""
    request = request or AuthorizeRequest()
    selected = select(AccountSelection(input=request.input)) if select else None
    hint = request.account if request.account is not None else selected

    return AccountRequest(hint=hint, pin_to=request.pin_to)


def bind_grant_vault(source: CredentialSource, agent: str, link: VaultLink) -> bool:
    """Lets `agent` reach its relay's grants for `source`, when it's an OAuth connection.

    Returns whether `source` keeps its grants on the relay, and raises if another agent already serves it.
    """
    binding = find_binding(source)
    if binding is not None:
        binding.bind(agent, link)

    return binding is not None


def unbind_grant_vault(source: CredentialSource, agent: str) -> None:
    """Frees `source` for another agent once `agent` stops serving it."""
    if (binding := find_binding(source)) is not None:
        binding.unbind(agent)


def receive_revocation(source: CredentialSource, revocation: Revocation) -> None:
    """Tells `source`'s watchers that the network revoked a grant, when `source` keeps its grants there."""
    if (binding := find_binding(source)) is not None:
        binding.receive_revocation(revocation)


def construct_scope_record(
    scopes: ConnectionScopes, token: str = DEFAULT_TOKEN
) -> Scopes:
    if isinstance(scopes, list):
        return {token: list(scopes)}

    return {name: list(granted) for name, granted in scopes.items()}


def resolve_profile(
    endpoints: OAuthEndpoints | None, profile: OAuthProfile | None
) -> OAuthProfile:
    if profile is not None and endpoints is None:
        return profile

    if endpoints is not None and profile is None:
        return construct_standard_profile(endpoints)

    raise AgentJamError("oauth_connection() takes either endpoints or a profile")


def compute_challenge(verifier: str) -> str:
    return encode_base64url(hashlib.sha256(verifier.encode()).digest())


def compute_granted_scopes(parsed: ParsedTokens, requested: Scopes) -> Scopes:
    reported = parsed.scopes or {}

    return {
        name: reported[name] if name in reported else requested.get(name, [])
        for name in parsed.tokens
    }


def construct_refusal(error: TokenError) -> AgentJamError:
    reason = error.description if error.description is not None else error.code

    return AgentJamError(f"The provider refused the token request: {reason}")


REFRESH_RETRY = BackoffTiming(delay=0.5, max_delay=2)
"""How long a refresh backs off before asking a provider that failed to answer again."""

MAX_REFRESH_RETRIES = 3


def is_provider_busy(status: int) -> bool:
    return status >= 500 or status in (408, 429)


class OAuthFlow:
    """Runs the provider's side of an OAuth connection's flow, which its profile and client decide."""

    def __init__(
        self,
        *,
        provider: str,
        profile: OAuthProfile,
        client: OAuthClient,
        redirect_uri: str,
    ) -> None:
        self.listeners: dict[ConnectionListener, None] = {}
        self._provider = provider
        self._profile = profile
        self._client = client
        self._redirect_uri = redirect_uri

    def mint_link(
        self, scopes: Scopes, login_hint: str | None = None, bound: bool = False
    ) -> MintedLink:
        state = f"{self._provider}.{secrets.token_urlsafe(16)}"
        verifier = secrets.token_urlsafe(32) if self._profile.pkce else None
        construct_account_params = self._profile.construct_account_params
        is_picking = bound or login_hint is not None
        account_params = (
            construct_account_params(login_hint)
            if is_picking and construct_account_params is not None
            else {}
        )
        params = {
            **self._profile.construct_authorize_params(scopes),
            **account_params,
            "response_type": "code",
            "client_id": self._client.client_id,
            "redirect_uri": self._redirect_uri,
            "state": state,
        }
        if verifier is not None:
            params |= {
                "code_challenge": compute_challenge(verifier),
                "code_challenge_method": "S256",
            }

        url = httpx.URL(self._profile.endpoints.authorize).copy_merge_params(params)

        return MintedLink(state=state, verifier=verifier, url=str(url))

    async def parse_tokens(
        self, body: TokenResponse, previous: dict[str, Tokens] | None = None
    ) -> ParsedTokens:
        parsed = self._profile.parse_tokens(body, previous)
        issued = parsed.tokens.get(self._profile.default_token)
        fetch_account = self._profile.fetch_account
        if fetch_account is None or issued is None:
            return parsed

        account = await fetch_account(issued, parsed.account)

        return parsed.model_copy(update={"account": account})

    async def request_tokens(
        self, form: dict[str, str]
    ) -> tuple[TokenResponse, TokenError | None]:
        return self._read_answer(await self._post_tokens(form))

    async def _post_tokens(self, form: dict[str, str]) -> httpx.Response:
        return await post_form(
            self._profile.endpoints.token,
            {
                "client_id": self._client.client_id,
                "client_secret": self._client.client_secret,
                **form,
            },
            {"accept": "application/json"},
        )

    def _read_answer(
        self, response: httpx.Response
    ) -> tuple[TokenResponse, TokenError | None]:
        try:
            body: TokenResponse = response.json()
        except ValueError:
            body = {}

        return body, self._profile.read_error(response, body)

    async def _request_refresh(
        self, refresh_token: str
    ) -> tuple[TokenResponse, TokenError | None]:
        form = {"grant_type": "refresh_token", "refresh_token": refresh_token}
        retries = 0

        while True:
            is_last_try = retries == MAX_REFRESH_RETRIES

            try:
                response = await self._post_tokens(form)
                if not is_provider_busy(response.status_code) or is_last_try:
                    return self._read_answer(response)
            except httpx.TransportError:
                if is_last_try:
                    raise

            await asyncio.sleep(compute_backoff(retries, REFRESH_RETRY))
            retries += 1

    async def refresh_tokens(
        self,
        name: str,
        refresh_token: str,
        previous: dict[str, Tokens] | None = None,
    ) -> RefreshedTokens:
        body, error = await self._request_refresh(refresh_token)
        if error is not None and error.code in self._profile.lost_grant_errors:
            raise LostGrantError(f"The provider lost the grant ({error.code})")

        if error is not None:
            raise construct_refusal(error)

        tokens = self._profile.parse_tokens(body, previous).tokens
        if (issued := tokens.get(name)) is None:
            raise AgentJamError(
                f'The provider\'s refresh response has no token named "{name}"'
            )

        kept = (
            issued
            if issued.refresh_token is not None
            else issued.model_copy(update={"refresh_token": refresh_token})
        )

        return RefreshedTokens(
            tokens={**tokens, name: kept}, access_token=issued.access_token
        )

    async def revoke_tokens(
        self, tokens: dict[str, Tokens], *, keep_shared: bool
    ) -> None:
        for name, issued in tokens.items():
            if not keep_shared or name not in self._profile.shared_tokens:
                await self._profile.revoke_tokens(issued, self._client)

    def emit(self, event: ConnectionEvent) -> None:
        for listener in list(self.listeners):
            listener(event)


class OAuthConnection(SkillConnection):
    """An OAuth 2.0 connection whose flow the executor runs itself. Build one with `oauth_connection()`.

    It keeps its grants on the relay the agent connects to.
    """

    def __init__(
        self,
        *,
        provider: str,
        scopes: Scopes,
        profile: OAuthProfile,
        client: OAuthClient,
        redirect_uri: str,
        access_url: str | None,
        revoke_on_end: bool,
        select: AccountSelector | None,
        label: str,
        icon: str | None,
    ) -> None:
        super().__init__(provider=provider, scopes=scopes)
        self.revoke_on_end = revoke_on_end
        """Whether a grant is revoked with the provider once no task or schedule uses it."""
        self._profile = profile
        self._client = client
        self._redirect_uri = redirect_uri
        self._access_url = access_url
        self._select = select
        self._label = label
        self._icon = icon
        self._flow = OAuthFlow(
            provider=provider, profile=profile, client=client, redirect_uri=redirect_uri
        )
        settings = VaultSettings(
            provider=provider,
            requested=scopes,
            implied_scopes=profile.implied_scopes,
            revoke_on_end=revoke_on_end,
        )
        self._binding = VaultBinding(provider, self._flow.emit)
        self._vault: GrantVault = RemoteGrantVault(settings, self._flow, self._binding)

        self._chooser = Chooser(
            provider=provider,
            label=f"{label} account",
            redirect_uri=redirect_uri,
            key=construct_chooser_key(client.client_secret),
            options=[
                ChooserOption(
                    option=provider,
                    provider=provider,
                    label=label,
                    icon=icon,
                    vault=self._vault,
                )
            ],
            emit=self._flow.emit,
        )

    async def authorize(
        self, grant: ConnectionGrant, request: AuthorizeRequest | None = None
    ) -> str | None:
        """Pins `grant` to one of the principal's accounts, or returns where they connect or choose one.

        That's the account `request` or `select` names, else their only account, which a link widens when it lacks
        scopes, else a consent link when they have none, else the account chooser.

        Args:
            grant: The task or schedule that needs the account.
            request: What the proposal says about the account to use.
        Returns:
            The URL to connect or choose at, or None once `grant` is pinned to a covering account.
        """
        account_request = construct_account_request(request, self._select)

        return await resolve_account(self._chooser, grant, account_request)

    async def respond(self, url: str | httpx.URL) -> SourceResponse | None:
        """Answers a request to the connection's account chooser, which `authorize()` links to once the human must pick an account.

        A custom server passes each request at `redirect_uri` here before `callback()`.

        Args:
            url: The request's URL, absolute or relative to `redirect_uri`.
        Returns:
            The chooser's response, or None when `url` is a provider's callback rather than the chooser.
        """
        return await answer_chooser(
            self._chooser, httpx.URL(self._redirect_uri).join(url)
        )

    async def accounts(self, grant: ConnectionGrant) -> list[ListedAccount]:
        """Lists the accounts the principal of `grant` connected, with whether each covers the connection's scopes.

        Args:
            grant: A task or schedule of the principal.
        Returns:
            The accounts, in the order they were connected.
        """
        return await self._vault.list_accounts(grant)

    async def construct_access_url(self, grant: ConnectionGrant) -> str:
        """Returns where the principal changes what their account lets `grant` reach.

        It's the connection's `access_url`, else the provider's own page for it, else a fresh consent link.

        Args:
            grant: The running task that lacks access.

        Returns:
            The URL.
        """
        if self._access_url is not None:
            return self._access_url

        if self._profile.construct_access_url is not None:
            return self._profile.construct_access_url(self._client)

        return await self._vault.link(grant)

    async def callback(self, url: str | httpx.URL) -> ConnectionGrant:
        """Finishes an authorization when the provider redirects the human back to `redirect_uri`.

        Args:
            url: The callback request's URL, absolute or relative to `redirect_uri`.

        Returns:
            The grant that became connected.

        Raises:
            ConnectionFailedError: If connecting failed, such as when the provider refuses the code, but the human can try again at its `url`.
            AlreadyConnectedError: If the human already connected the account at this link, such as by opening it a second time.
            AgentJamError: If the human denied access or some of the scopes, the authorization expired, or the provider refuses the code.
        """
        query = httpx.URL(self._redirect_uri).join(url).params
        state = query.get("state", "")

        if (denial := query.get("error")) is not None:
            reason = f"The human denied access ({denial})"
            for grant in await self._vault.deny(state):
                self._flow.emit(
                    ConnectionDenied(provider=self.provider, grant=grant, reason=reason)
                )

            raise AgentJamError(reason)

        if (code := query.get("code")) is None:
            raise AgentJamError("The OAuth callback has no code")

        authorization = await self._vault.consume(state)

        return await self._exchange(state, authorization, code)

    async def token(self, holder: ConnectionHolder, name: str | None = None) -> str:
        """Returns a current access token for `holder`, refreshing it once for concurrent callers when it expires.

        Args:
            holder: The task or schedule using the account.
            name: The token's name. Defaults to the profile's default token.

        Returns:
            The access token.

        Raises:
            ConnectionRevokedError: Once access is lost.
            AgentJamError: If the grant has no such token, or the provider refuses a refresh.
        """
        wanted = name if name is not None else self._profile.default_token

        return await self._vault.read_token(holder, wanted)

    async def account(self, holder: ConnectionHolder) -> Account | None:
        """Returns the account `holder` uses.

        Args:
            holder: The task or schedule using the account.

        Returns:
            The account, if the provider's token response named it.

        Raises:
            ConnectionRevokedError: Once access is lost.
        """
        return await self._vault.read_account(holder)

    async def release(self, holder: ConnectionHolder) -> None:
        """Stops `holder` from using the principal's account, revoking the grant once nothing uses it with `revoke_on_end`.

        Args:
            holder: The task or schedule that ended.
        """
        await self._vault.release(holder)

    async def hand_over(
        self, from_holder: ConnectionHolder, to_holder: ConnectionHolder
    ) -> None:
        """Pins `to_holder` to the account `from_holder` uses, if any, so it keeps it once `from_holder` is released.

        Args:
            from_holder: The completed task whose account to hand over.
            to_holder: The subscription the task started.
        """
        await self._vault.hand_over(from_holder, to_holder)

    async def revoke(self, principal: str, account_id: str | None = None) -> None:
        """Revokes a human's grant for one account with the provider, or for each of their accounts, and forgets its tokens.

        It ends every task and schedule that uses a revoked grant.

        Args:
            principal: The human whose account to disconnect.
            account_id: The account to disconnect, or every one of the human's when left out.
        Raises:
            AgentJamError: If the provider refuses the revocation.
        """
        await self._vault.revoke(principal, account_id)

    async def revoke_account(self, revocation: AccountRevocation) -> None:
        """Ends every grant of the account that `revocation` names, or of its `subject`, without calling the provider.

        Args:
            revocation: The account, and why its access ended.
        """
        await self._vault.revoke_account(revocation)

    async def list_grants(self) -> list[ConnectionGrant]:
        """Lists the tasks and schedules holding a grant, with the human each acts for.

        Returns:
            The grants.
        Raises:
            AgentJamError: If no agent connected the connection yet.
        """
        return await self._vault.list_grants()

    def watch(self, listener: ConnectionListener) -> Callable[[], None]:
        """Calls `listener` on every connection event.

        Args:
            listener: Called with each event.

        Returns:
            A function that stops calling `listener`.
        """
        self._flow.listeners[listener] = None

        def stop() -> None:
            self._flow.listeners.pop(listener, None)

        return stop

    async def _exchange(
        self, state: str, authorization: PendingAuthorization, code: str
    ) -> ConnectionGrant:
        try:
            settled = await self._store_issued(state, authorization, code)
        except Exception as error:
            # WARNING: the exchange's own failure is what the callback reports, so a failed reopening only leaves the old link.
            reopened = None
            with contextlib.suppress(Exception):
                reopened = await self._vault.reopen_link(state)

            if reopened is None:
                raise

            self._emit_relink(
                reopened, "Connecting failed, so try again at the new link"
            )
            raise ConnectionFailedError(
                self.provider, describe_error(error), reopened.url
            ) from error

        self._emit_relink(settled.relink, "Grant every permission the link asks for")

        for grant in settled.ready:
            self._flow.emit(
                ConnectionReady(
                    provider=self.provider, grant=grant, account=settled.account
                )
            )

        if settled.ready:
            return settled.ready[0]

        raise AgentJamError(
            "The human didn't grant every scope, so they must consent again at a new link"
            if settled.relink is not None
            else "No task waits on this authorization any more"
        )

    async def _store_issued(
        self, state: str, authorization: PendingAuthorization, code: str
    ) -> SettledGrant:
        form = {
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": self._redirect_uri,
        }
        if authorization.verifier is not None:
            form["code_verifier"] = authorization.verifier

        body, error = await self._flow.request_tokens(form)
        if error is not None:
            raise construct_refusal(error)

        granted = compute_granted_scopes(
            self._profile.parse_tokens(body, None), authorization.scopes
        )

        return await self._vault.store_grant(state, body, granted)

    def _emit_relink(self, relink: Relink | None, reason: str) -> None:
        if relink is None:
            return

        for grant in relink.grants:
            self._flow.emit(
                ConnectionRequired(
                    provider=self.provider, grant=grant, url=relink.url, reason=reason
                )
            )


def oauth_connection(
    *,
    provider: str,
    scopes: ConnectionScopes,
    client_id: str,
    client_secret: str,
    redirect_uri: str,
    endpoints: OAuthEndpoints | None = None,
    profile: OAuthProfile | None = None,
    access_url: str | None = None,
    revoke_on_end: bool = False,
    select: AccountSelector | None = None,
    label: str | None = None,
    icon: str | None = None,
) -> OAuthConnection:
    """Connects a skill to a human's account with an OAuth 2.0 provider, whose flow runs from either its `endpoints` or a `profile`.

    Each human can connect several accounts, and each task or schedule is pinned to one: the one its proposal names,
    else their only one, else the one they pick from the connection's chooser. Later work reuses an account's grant
    while it covers their scopes, whichever agent requested it.

    Args:
        provider: 1 to 64 lowercase letters, digits, hyphens or underscores.
        scopes: The OAuth scopes the skill asks the human to grant, as a list or lists keyed by token name.
        client_id: The OAuth client id the provider issued to the executor.
        client_secret: The OAuth client secret the provider issued to the executor.
        redirect_uri: The executor's callback URL registered with the provider, which passes each request to `agent.receive_oauth()`, or to `callback()` on a custom server.
        endpoints: The provider's endpoints, which treat it as a standard OAuth 2.0 provider.
        profile: How to run the provider's flow, for providers that depart from the standard.
        access_url: Where a connected human changes what the executor reaches. Defaults to the provider's own page, else a fresh consent link.
        revoke_on_end: Whether to revoke access with the provider once no task or schedule uses a grant.
        select: Reads the id or address of the account a proposal uses, such as its `account` input, which skips the chooser.
        label: The provider's name on the pages the human sees, such as "Google" in "Connect another Google account". Defaults to `provider`.
        icon: An inline `<svg>` drawn beside the provider's buttons on the account chooser, such as its logo. The page includes it as is, so never build it from untrusted input.

    Returns:
        A connection to list in a skill's `connections`.

    Raises:
        AgentJamError: If both `endpoints` and a `profile` are passed, or neither.
    """
    resolved = resolve_profile(endpoints, profile)

    return OAuthConnection(
        provider=provider,
        scopes=construct_scope_record(scopes, resolved.default_token),
        profile=resolved,
        client=OAuthClient(client_id=client_id, client_secret=client_secret),
        redirect_uri=redirect_uri,
        access_url=access_url,
        revoke_on_end=revoke_on_end,
        select=select,
        label=provider if label is None else label,
        icon=icon,
    )


def construct_holder_key(holder: ConnectionHolder) -> str:
    return encode_json([holder.requester, holder.id])


@dataclass(kw_only=True)
class Expectation:
    providers: set[str]
    outcome: asyncio.Future[None]


class Readiness:
    """Holds back one-off tasks until the requester's human connected every account their skill still needs."""

    def __init__(self) -> None:
        self._awaited: dict[str, Expectation] = {}

    def expect(self, holder: ConnectionHolder, providers: Sequence[str]) -> None:
        if not providers:
            return

        self._awaited[construct_holder_key(holder)] = Expectation(
            providers=set(providers),
            outcome=asyncio.get_running_loop().create_future(),
        )

    def settle(self, provider: str, holder: ConnectionHolder) -> None:
        entry = self._awaited.get(construct_holder_key(holder))
        if entry is None or provider not in entry.providers:
            return

        entry.providers.discard(provider)
        if not entry.providers and not entry.outcome.done():
            entry.outcome.set_result(None)

    async def wait(self, holder: ConnectionHolder, signal: Signal) -> None:
        """Returns once `holder` is ready, and raises the signal's reason if it aborted first."""
        key = construct_holder_key(holder)
        if (entry := self._awaited.get(key)) is None:
            return

        try:
            await guard(entry.outcome, signal)
        finally:
            self._awaited.pop(key, None)

    def forget(self, holder: ConnectionHolder) -> None:
        self._awaited.pop(construct_holder_key(holder), None)


class VerdictGate:
    """Holds back the connection events of each proposal still being judged, since a relay tracks only the actions
    a proposal's verdict asked for."""

    def __init__(self) -> None:
        self._held: dict[str, list[HolderEvent]] = {}

    def close(self, holder: ConnectionHolder) -> None:
        self._held[construct_holder_key(holder)] = []

    def defer(self, event: HolderEvent) -> bool:
        """Keeps `event` until its proposal's gate opens, telling whether it did."""
        held = self._held.get(construct_holder_key(event.grant))
        if held is None:
            return False

        held.append(event)

        return True

    def open(self, holder: ConnectionHolder) -> list[HolderEvent]:
        """Opens the proposal's gate once its verdict is posted, returning the events it held back."""
        return self._held.pop(construct_holder_key(holder), [])
