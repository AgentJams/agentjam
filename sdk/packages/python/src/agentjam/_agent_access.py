import asyncio
from collections.abc import Awaitable, Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass
from functools import partial
from typing import Any, Literal, assert_never

import httpx

from agentjam._any_of import AnyOfConnection, AnyOfCredentials, list_leaves
from agentjam._connections import (
    AccessLinkingSource,
    AccountReadingSource,
    AccountRevokingSource,
    AuthorizeRequest,
    ConnectionDenied,
    ConnectionEvent,
    ConnectionGrant,
    ConnectionHolder,
    ConnectionReady,
    ConnectionRequired,
    ConnectionRevoked,
    CredentialSource,
    HolderEvent,
    Readiness,
    VerdictGate,
    bind_grant_vault,
    receive_revocation,
    unbind_grant_vault,
)
from agentjam._errors import AgentJamError
from agentjam._protocol import (
    ConnectedAccount,
    ConnectionReadyEnvelope,
    ConnectionRecheckEnvelope,
    ConnectionRelinkEnvelope,
    ConnectionRequiredEnvelope,
    ConnectionRevokedEnvelope,
    RejectEnvelope,
)
from agentjam._providers import AccountRevocation
from agentjam._relay.base import CredentialChannel, Draft
from agentjam._relay.grants import OAuthChannel
from agentjam._secrets import (
    SecretSource,
    construct_secret_source,
    is_secret_connection,
    is_secret_source,
)
from agentjam._signals import Signal
from agentjam._tasks.access import AccessOptions, AccessWait, AccessWaits
from agentjam._tasks.incoming import ConnectionAccess
from agentjam._types import (
    Account,
    ConnectionFetch,
    DeclaredConnection,
    ProposalAction,
    SecretConnection,
    SkillHandler,
)
from agentjam._utils import create_id, resolve_value, spawn
from agentjam._vaults.remote import Revocation, VaultLink
from agentjam._vaults.vault import LOST_GRANT, construct_grant, list_requesters

AccessRequirer = Callable[[DeclaredConnection, AccessOptions, Signal], Awaitable[None]]

AccessReconnector = Callable[[CredentialSource, AccessOptions, Signal], Awaitable[None]]


@dataclass(frozen=True)
class AccessLink:
    name: str
    """The name the agent connects under."""
    post: Callable[[Draft], Awaitable[None]]
    channel: Callable[[str], CredentialChannel]
    """Returns the relay connection's credential channel for the provider's secret connection."""
    oauth: Callable[[str], OAuthChannel]
    """Returns the relay connection's channel for the grants of the provider's OAuth connection."""
    cancel: Callable[[ConnectionHolder, str], None]
    """Cancels the running task the holder names, if there is one."""
    on_error: Callable[[Exception], None]


def compute_action_kind(
    source: CredentialSource,
) -> Literal["oauth", "credential_form"]:
    return "credential_form" if is_secret_source(source) else "oauth"


def assert_leaves_undeclared(sources: Sequence[CredentialSource]) -> None:
    """Refuses an any-of connection's option that a skill also declares directly, whose events would reach requesters twice."""
    declared = {source.provider for source in sources}
    reused = next(
        (
            leaf
            for source in sources
            if isinstance(source, AnyOfConnection)
            for leaf in list_leaves(source)
            if leaf.provider in declared
        ),
        None,
    )

    if reused is not None:
        raise AgentJamError(
            f"The {reused.provider} connection is an option of an any-of connection, so no skill can also declare it directly"
        )


async def read_credentials(
    source: CredentialSource, holder: ConnectionHolder, name: str | None
) -> str | AnyOfCredentials:
    """Reads `holder`'s credentials from `source`: a token, or an any-of connection's option, account and token."""
    if isinstance(source, AnyOfConnection):
        return await source.credentials(holder)

    return await source.token(holder, name)


def construct_connected_account(event: ConnectionReady) -> ConnectedAccount | None:
    if event.account is None:
        return None

    return ConnectedAccount(
        provider=event.via or event.provider,
        id=event.account.id,
        name=event.account.name,
    )


class AccessBroker:
    """Reaches the accounts each skill's connections hold, and asks humans for the ones a task or schedule lacks."""

    def __init__(
        self, skills: Sequence[SkillHandler[Any, Any]], link: AccessLink
    ) -> None:
        self.readiness = Readiness()
        self._gate = VerdictGate()
        self._waits = AccessWaits()
        self._link = link
        self._sources = {skill.name: self._construct_sources(skill) for skill in skills}
        assert_leaves_undeclared(self.list_sources())
        self._vaulted = {
            id(source) for source in self.list_sources() if self._bind_vaults(source)
        }
        self._unwatch = [
            source.watch(partial(self._hear, source)) for source in self.list_sources()
        ]

    def list_sources(self) -> list[CredentialSource]:
        unique = {
            id(source): source
            for sources in self._sources.values()
            for source in sources.values()
        }

        return list(unique.values())

    def list_leaves(self) -> list[CredentialSource]:
        """Every declared source, plus the options of each any-of connection, which hold its grants and answer its callbacks."""
        sources = self.list_sources()
        unique = {
            id(source): source
            for source in [
                *sources,
                *(leaf for source in sources for leaf in list_leaves(source)),
            ]
        }

        return list(unique.values())

    def list_skill_sources(self, skill: str | None) -> list[CredentialSource]:
        return list(self._find_sources(skill).values())

    @property
    def holds_vaulted(self) -> bool:
        """Whether a skill declares an OAuth connection that keeps its grants on the network."""
        return bool(self._vaulted)

    def stop_watching(self) -> None:
        for stop in self._unwatch:
            stop()

        for source in self.list_leaves():
            unbind_grant_vault(source, self._link.name)

    def receive_revocation(self, provider: str, revocation: Revocation) -> None:
        """Tells the watchers of each connection to `provider` that the network revoked a grant it kept."""
        for source in self.list_leaves():
            if source.provider == provider:
                receive_revocation(source, revocation)

    async def list_actions(
        self, skill: str | None, grant: ConnectionGrant, input: Any
    ) -> list[ProposalAction]:
        """Lists the links where the grant's human connects the accounts the skill still lacks for it.

        Each connection reads the account the proposal's `input` names, if it selects one.
        """
        sources = self.list_skill_sources(skill)
        request = AuthorizeRequest(input=input)
        urls = await asyncio.gather(
            *(source.authorize(grant, request) for source in sources)
        )

        return [
            ProposalAction(
                kind=compute_action_kind(source), provider=source.provider, url=url
            )
            for source, url in zip(sources, urls, strict=True)
            if url is not None
        ]

    def construct_access(
        self, skill: str | None, holder: ConnectionHolder
    ) -> ConnectionAccess:
        """Builds how the holder's task or schedule reaches the accounts of the skill's connections."""

        async def read_skill_credentials(
            connection: CredentialSource, name: str | None
        ) -> str | AnyOfCredentials:
            source = self._find_source(skill, connection.provider)

            return await read_credentials(source, holder, name)

        async def read_account(connection: CredentialSource) -> Account | None:
            source = self._find_source(skill, connection.provider)
            if not isinstance(source, AccountReadingSource):
                return None

            return await source.account(holder)

        def construct_fetch(connection: SecretConnection) -> ConnectionFetch:
            source = self._find_secret_source(skill, connection.provider)

            async def fetch(
                url: str,
                *,
                method: str = "GET",
                headers: Mapping[str, str] | None = None,
                content: bytes | str | None = None,
                json: Any = None,
            ) -> httpx.Response:
                return await source.fetch(
                    holder,
                    url,
                    method=method,
                    headers=headers,
                    content=content,
                    json=json,
                )

            return fetch

        async def read_config(connection: SecretConnection) -> dict[str, str]:
            source = self._find_secret_source(skill, connection.provider)

            return await source.config(holder)

        return ConnectionAccess(
            credentials=read_skill_credentials,
            account=read_account,
            connection_fetch=construct_fetch,
            connection_config=read_config,
        )

    def construct_requirer(
        self, skill: str | None, grant: ConnectionGrant, proposal_id: str
    ) -> AccessRequirer:
        """Builds how the running task `proposal_id` asks its human for access it lacks.

        It requires the action, then re-runs `verify` with backoff, sooner once the connection is ready, and requires
        it again if a ready connection still doesn't verify.
        """

        async def require_access(
            connection: DeclaredConnection, options: AccessOptions, signal: Signal
        ) -> None:
            source = self._find_source(skill, connection.provider)

            async def locate() -> str | None:
                if options.url is not None:
                    return options.url

                return await self._construct_access_url(source, grant)

            wait = AccessWait(connection.provider, grant, proposal_id)
            await self._await_access(wait, options, locate, signal)

        return require_access

    def construct_reconnector(
        self, skill: str | None, grant: ConnectionGrant, proposal_id: str
    ) -> AccessReconnector:
        """Builds how the running task `proposal_id` waits on its human to connect an account again at a fresh link."""

        async def reconnect(
            connection: CredentialSource, options: AccessOptions, signal: Signal
        ) -> None:
            source = self._find_source(skill, connection.provider)

            async def locate() -> str | None:
                return await source.authorize(grant)

            wait = AccessWait(connection.provider, grant, proposal_id)
            asked = grant.id == proposal_id
            await self._await_access(wait, options, locate, signal, asked=asked)

        return reconnect

    async def require_lost_access(
        self, source: CredentialSource, loss: Revocation
    ) -> list[ConnectionHolder]:
        """Asks the human to connect `source` again for each holder of a grant its provider stopped honoring, returning the holders that can't wait."""

        async def ask(holder: ConnectionHolder) -> list[ConnectionHolder]:
            grant = construct_grant(holder, loss.principal)

            try:
                url = await source.authorize(grant)
                if url is None:
                    return []

                await self._post_required(
                    holder.requester, holder.id, source.provider, url, loss.reason
                )
            except Exception:
                return [holder]

            return []

        ended = await asyncio.gather(*(ask(holder) for holder in loss.holders))

        return [holder for holders in ended for holder in holders]

    async def relink(self, envelope: ConnectionRelinkEnvelope) -> None:
        """Gives the human a fresh link to connect again for a schedule paused on it, such as once its last link expired."""
        grant = ConnectionGrant(
            requester=envelope.sender,
            id=envelope.proposal_id,
            principal=envelope.principal,
        )
        source = self._find_declared_source(envelope.provider)
        url = await source.authorize(grant)
        if url is None:
            await self.announce(
                ConnectionReady(provider=envelope.provider, grant=grant)
            )

            return

        await self._post_required(
            envelope.sender, envelope.proposal_id, envelope.provider, url, LOST_GRANT
        )

    async def recheck(self, envelope: ConnectionRecheckEnvelope) -> None:
        """Readies a proposal still waiting on a provider once the account another proposal connected covers it, leaving its link otherwise."""
        grant = ConnectionGrant(
            requester=envelope.sender,
            id=envelope.proposal_id,
            principal=envelope.principal,
        )
        source = self._find_declared_source(envelope.provider)
        if await source.authorize(grant) is not None:
            return

        await self.announce(ConnectionReady(provider=envelope.provider, grant=grant))

    def hold_events(self, holder: ConnectionHolder) -> None:
        """Holds back the connection events of the holder's proposal while it's judged, since its requester must hear
        its verdict first."""
        self._gate.close(holder)

    def release_events(self, holder: ConnectionHolder) -> None:
        """Tells the requester the events held back for the holder's proposal, once its verdict is posted."""
        spawn(self._announce_each(self._gate.open(holder)))

    def drop_events(self, holder: ConnectionHolder) -> None:
        """Forgets the events held back for the holder's proposal, whose verdict never reached its requester."""
        self._gate.open(holder)

    async def announce(self, event: ConnectionEvent) -> None:
        """Tells the requesters a connection event concerns about it."""
        if isinstance(event, HolderEvent) and self._gate.defer(event):
            return

        match event:
            case ConnectionReady():
                self.readiness.settle(event.provider, event.grant)
                await self._post_ready(
                    event.grant.requester,
                    event.grant.id,
                    event.provider,
                    construct_connected_account(event),
                )
                self._waits.wake(event.provider, event.grant)

            case ConnectionRequired():
                waiting = self._waits.list_waiting(event.provider, event.grant)
                await asyncio.gather(
                    *(
                        self._link.post(
                            ConnectionRequiredEnvelope(
                                id=create_id(),
                                to=event.grant.requester,
                                proposal_id=proposal_id,
                                provider=event.provider,
                                url=event.url,
                                reason=event.reason,
                            )
                        )
                        for proposal_id in waiting or [event.grant.id]
                    )
                )

            case ConnectionDenied():
                await self._deny(event.grant, event.reason)

            case ConnectionRevoked():
                await asyncio.gather(
                    *(
                        self._link.post(
                            ConnectionRevokedEnvelope(
                                id=create_id(),
                                to=requester,
                                provider=event.provider,
                                principal=event.principal,
                                reason=event.reason,
                                holders=[
                                    held
                                    for held in event.holders
                                    if held.requester == requester
                                ],
                            )
                        )
                        for requester in event.requesters
                    )
                )

            case _:
                assert_never(event)

    async def revoke_account(
        self, provider: str, revocation: AccountRevocation
    ) -> None:
        """Ends every grant of the account that `revocation` names, through each connection to `provider` that can."""
        revocations = [
            source.revoke_account(revocation)
            for source in self.list_leaves()
            if source.provider == provider and isinstance(source, AccountRevokingSource)
        ]
        if not revocations:
            raise AgentJamError(
                f"{provider} revoked account {revocation.id}, but no {provider} connection can revoke accounts, so its grants stay until they fail"
            )

        await asyncio.gather(*revocations)

    def release(
        self, holder: ConnectionHolder, sources: Iterable[CredentialSource]
    ) -> None:
        """Stops the holder's ended task or schedule from using the accounts of `sources`."""
        spawn(self._release_each(holder, list(sources)))

    async def _release_each(
        self, holder: ConnectionHolder, sources: list[CredentialSource]
    ) -> None:
        try:
            await asyncio.gather(*(source.release(holder) for source in sources))
        except Exception as error:
            self._link.on_error(error)

    async def _deny(self, holder: ConnectionHolder, reason: str) -> None:
        self._link.cancel(holder, reason)
        self.release(holder, self.list_sources())
        await self._link.post(
            RejectEnvelope(
                id=create_id(), to=holder.requester, reply_to=holder.id, reason=reason
            )
        )

    async def _await_access(
        self,
        wait: AccessWait,
        options: AccessOptions,
        locate: Callable[[], Awaitable[str | None]],
        signal: Signal,
        *,
        asked: bool = False,
    ) -> None:
        """Requires the action at the link `locate` gives, unless the connection is ready or the work was `asked` already.

        It then re-runs `verify` with backoff, sooner once the connection is ready, and requires the action again if a
        ready connection still doesn't verify.
        """
        grant, proposal_id, provider = wait.holder, wait.proposal_id, wait.provider

        async def require() -> None:
            url = await locate()
            if url is None:
                return

            await self._post_required(
                grant.requester, proposal_id, provider, url, options.reason
            )

        async def check(woken: bool) -> bool:
            announced = woken and grant.id == proposal_id

            if await resolve_value(options.verify()):
                if not announced:
                    await self._post_ready(grant.requester, proposal_id, provider)

                return True

            if woken:
                await require()

            return False

        if not asked:
            await require()

        await self._waits.poll(wait, signal, check)

    async def _post_required(
        self, requester: str, proposal_id: str, provider: str, url: str, reason: str
    ) -> None:
        await self._link.post(
            ConnectionRequiredEnvelope(
                id=create_id(),
                to=requester,
                proposal_id=proposal_id,
                provider=provider,
                url=url,
                reason=reason,
            )
        )

    async def _post_ready(
        self,
        requester: str,
        proposal_id: str,
        provider: str,
        account: ConnectedAccount | None = None,
    ) -> None:
        await self._link.post(
            ConnectionReadyEnvelope(
                id=create_id(),
                to=requester,
                proposal_id=proposal_id,
                provider=provider,
                account=account,
            )
        )

    def _hear(self, source: CredentialSource, event: ConnectionEvent) -> None:
        # WARNING: every instance hears the network's notice of a revoked grant, so only the revoking one tells requesters.
        if isinstance(event, ConnectionRevoked) and id(source) in self._vaulted:
            return

        spawn(self._announce_or_report(event))

    async def _announce_or_report(self, event: ConnectionEvent) -> None:
        try:
            await self.announce(event)
        except Exception as error:
            self._link.on_error(error)

    async def _announce_each(self, events: Sequence[ConnectionEvent]) -> None:
        for event in events:
            await self._announce_or_report(event)

    def _bind_vaults(self, source: CredentialSource) -> bool:
        """Binds the vault of each connection `source` holds its grants in, telling whether any keeps them on the network."""
        bound = [
            bind_grant_vault(
                leaf, self._link.name, self._construct_vault_link(leaf, source)
            )
            for leaf in list_leaves(source)
        ]

        return any(bound)

    def _construct_vault_link(
        self, leaf: CredentialSource, source: CredentialSource
    ) -> VaultLink:
        async def announce(revocation: Revocation) -> None:
            await self.announce(
                ConnectionRevoked(
                    provider=source.provider,
                    principal=revocation.principal,
                    requesters=list_requesters(revocation.holders),
                    holders=revocation.holders,
                    reason=revocation.reason,
                    account=revocation.account,
                )
            )

        return VaultLink(
            channel=partial(self._link.oauth, leaf.provider),
            announce=announce,
            require_again=partial(self.require_lost_access, source),
        )

    def _construct_sources(
        self, skill: SkillHandler[Any, Any]
    ) -> dict[str, CredentialSource]:
        sources: dict[str, CredentialSource] = {}
        for connection in skill.connections or []:
            if is_secret_connection(connection):
                sources[connection.provider] = construct_secret_source(
                    connection, partial(self._link.channel, connection.provider)
                )
            elif isinstance(connection, CredentialSource):
                sources[connection.provider] = connection
            else:
                raise AgentJamError(
                    f'The {connection.provider} connection of the "{skill.name}" skill must come from oauth_connection(), secret_connection() or another CredentialSource'
                )

        return sources

    def _find_sources(self, skill: str | None) -> dict[str, CredentialSource]:
        return {} if skill is None else self._sources.get(skill, {})

    def _find_source(self, skill: str | None, provider: str) -> CredentialSource:
        source = self._find_sources(skill).get(provider)
        if source is None:
            raise AgentJamError(
                f'The "{skill}" skill declares no {provider} connection'
            )

        return source

    def _find_declared_source(self, provider: str) -> CredentialSource:
        source = next(
            (source for source in self.list_sources() if source.provider == provider),
            None,
        )
        if source is None:
            raise AgentJamError(
                f"{self._link.name} declares no {provider} connection on any skill"
            )

        return source

    def _find_secret_source(self, skill: str | None, provider: str) -> SecretSource:
        source = self._find_source(skill, provider)
        if not is_secret_source(source):
            raise AgentJamError(
                f'The {provider} connection of the "{skill}" skill isn\'t a secret connection, so get its token with credentials()'
            )

        return source

    async def _construct_access_url(
        self, source: CredentialSource, grant: ConnectionGrant
    ) -> str:
        if not isinstance(source, AccessLinkingSource):
            raise AgentJamError(
                f"The {source.provider} connection can't link to its access settings, so require_access() needs a url"
            )

        return await source.construct_access_url(grant)
