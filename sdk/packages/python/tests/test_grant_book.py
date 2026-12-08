import itertools
from collections.abc import Iterator
from dataclasses import dataclass, field
from datetime import timedelta

import pytest

from agentjam import AccessRequiredError, AgentJamError, ConnectionRevokedError
from agentjam._providers import AccountRevocation, Tokens
from agentjam._relay import grant_book
from agentjam._relay.grant_book import GrantBook, HeldWork, RevocationNotice
from agentjam._relay.grants import (
    BusyLease,
    ClosedGrant,
    DeniedAuthorization,
    ExpiredConsumption,
    FreshLease,
    GrantDiscard,
    GrantedAccount,
    GrantRelink,
    IssuedGrant,
    LinkAuthorization,
    LinkedPlacement,
    LinkHolder,
    MintCoverage,
    MintPin,
    OAuthHolder,
    PendingConsumption,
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
    TokenRevocation,
    UnknownConsumption,
    UnknownPin,
)
from agentjam._types import Account, ConnectionGrant, ConnectionHolder
from agentjam._vaults.vault import Scopes, UnknownStateError

PROVIDER = "google"

GMAIL: Scopes = {"default": ["gmail"]}

CALENDAR: Scopes = {"default": ["calendar"]}

BOTH: Scopes = {"default": ["gmail", "calendar"]}

TASK = OAuthHolder(requester="alice", id="task-1", provider=PROVIDER)

SECOND = OAuthHolder(requester="alice", id="task-2", provider=PROVIDER)

BOBS = OAuthHolder(requester="bob", id="task-3", provider=PROVIDER)

ADA = Account(id="ada", name="ada@example.com")

OFFICE = Account(id="work", name="ada@work.example")

ACCESS = {"default": Tokens(access_token="access-1")}

EXPIRED = Tokens.model_validate(
    {"accessToken": "access-0", "refreshToken": "refresh-0", "expiresAt": 1}
)


def request(requested: Scopes = GMAIL) -> ScopeRequest:
    return ScopeRequest(requested=requested, implied_scopes={})


def held(holder: OAuthHolder) -> ConnectionHolder:
    return ConnectionHolder(requester=holder.requester, id=holder.id)


def issue(state: str, scopes: Scopes = GMAIL, account: Account = ADA) -> IssuedGrant:
    return IssuedGrant(
        provider=PROVIDER,
        state=state,
        tokens=ACCESS,
        scopes=scopes,
        account=account,
        revoke_on_end=True,
    )


@dataclass
class Desk:
    """A book of the inbox's grants, with the work its relay knows and the revocations it heard."""

    work: dict[str, HeldWork] = field(
        default_factory=lambda: {
            "alice": HeldWork(principal="alice@example.com"),
            "bob": HeldWork(principal="bob@example.com"),
        }
    )
    notices: list[RevocationNotice] = field(default_factory=list)
    states: Iterator[int] = field(default_factory=lambda: itertools.count(1))
    book: GrantBook = field(init=False)

    def __post_init__(self) -> None:
        self.book = GrantBook(
            "inbox",
            lookup=lambda holder: self.work.get(holder.requester),
            on_revoked=self.notices.append,
        )

    async def link(
        self, holder: OAuthHolder = TASK, scopes: Scopes = GMAIL, *, bound: bool = False
    ) -> str:
        """Stores a link minted for `holder` and returns its state."""
        state = f"state-{next(self.states)}"
        await self.book.store_link(
            LinkAuthorization(
                provider=PROVIDER,
                state=state,
                verifier="verifier",
                scopes=scopes,
                url=f"https://accounts.example/{state}",
                implied_scopes={},
                holder=LinkHolder(
                    requester=holder.requester, id=holder.id, requested=scopes
                ),
                bound=bound or None,
            )
        )

        return state

    async def connect(
        self,
        holder: OAuthHolder = TASK,
        *,
        scopes: Scopes = GMAIL,
        account: Account = ADA,
        tokens: Tokens | None = None,
    ) -> StoredGrant:
        """Connects `account` for `holder`, as the human consenting at a fresh link does."""
        state = await self.link(holder, scopes)
        await self.book.consume_link(PROVIDER, state)
        issued = issue(state, scopes, account).model_copy(
            update={"tokens": {"default": tokens or ACCESS["default"]}}
        )

        return await self.book.store_grant(issued)


@pytest.fixture
def desk() -> Desk:
    return Desk()


class TestAuthorizing:
    async def test_asks_for_a_link_with_the_requested_scopes_while_the_human_has_no_grant(
        self, desk: Desk
    ) -> None:
        assert await desk.book.authorize(TASK, request()) == MintCoverage(
            status="mint", scopes=GMAIL
        )

    async def test_holds_the_waiting_holder_on_the_grant_its_links_consent_stores(
        self, desk: Desk
    ) -> None:
        stored = await desk.connect()

        assert stored == StoredGrant(
            principal="alice@example.com", ready=[held(TASK)], unready=[]
        )
        assert await desk.book.lease_token(TASK, "default") == FreshLease(
            status="fresh", access_token="access-1"
        )
        assert await desk.book.read_account(TASK) == ADA

    async def test_pins_later_holders_to_the_humans_only_grant_once_it_covers_them(
        self, desk: Desk
    ) -> None:
        await desk.connect()

        assert await desk.book.authorize(SECOND, request()) == ReadyCoverage(
            status="ready"
        )
        assert await desk.book.list_holders(PROVIDER) == [
            ConnectionGrant(
                requester="alice", id="task-1", principal="alice@example.com"
            ),
            ConnectionGrant(
                requester="alice", id="task-2", principal="alice@example.com"
            ),
        ]

    async def test_widens_the_only_grants_scopes_when_it_covers_too_little(
        self, desk: Desk
    ) -> None:
        await desk.connect()

        assert await desk.book.authorize(SECOND, request(CALENDAR)) == MintCoverage(
            status="mint", scopes=BOTH
        )

    async def test_shares_the_pending_link_with_another_holder_it_covers(
        self, desk: Desk
    ) -> None:
        state = await desk.link()

        assert await desk.book.authorize(SECOND, request()) == RequiredCoverage(
            status="required", url=f"https://accounts.example/{state}"
        )

    async def test_carries_the_holders_of_a_link_a_wider_one_replaces_onto_it(
        self, desk: Desk
    ) -> None:
        first = await desk.link()
        wider = await desk.link(SECOND, BOTH)
        await desk.book.consume_link(PROVIDER, wider)

        stored = await desk.book.store_grant(issue(wider, BOTH))

        assert stored.ready == [held(TASK), held(SECOND)]
        assert isinstance(
            await desk.book.consume_link(PROVIDER, first), PendingConsumption
        )

    async def test_lets_a_superseded_links_consent_ready_the_holders_that_moved_to_its_replacement(
        self, desk: Desk
    ) -> None:
        first = await desk.link()
        await desk.link(SECOND, BOTH)
        await desk.book.consume_link(PROVIDER, first)

        stored = await desk.book.store_grant(issue(first))

        assert (stored.ready, stored.unready, stored.relink) == (
            [held(TASK)],
            [held(SECOND)],
            None,
        )

    async def test_asks_for_a_replacement_link_for_the_holders_a_partial_consent_left_waiting(
        self, desk: Desk
    ) -> None:
        state = await desk.link(TASK, BOTH)
        await desk.book.consume_link(PROVIDER, state)

        stored = await desk.book.store_grant(issue(state, GMAIL))
        placed = await desk.book.store_link(
            LinkAuthorization(
                provider=PROVIDER,
                state="relinked",
                verifier=None,
                scopes=BOTH,
                url="https://accounts.example/relinked",
                implied_scopes={},
                replaces=state,
            )
        )

        assert stored == StoredGrant(
            principal="alice@example.com",
            ready=[],
            unready=[held(TASK)],
            relink=GrantRelink(scopes=BOTH, replaces=state),
            discard=GrantDiscard(keep_shared=False),
        )
        assert placed == LinkedPlacement(
            status="linked", url="https://accounts.example/relinked"
        )
        assert await desk.book.authorize(TASK, request(BOTH)) == RequiredCoverage(
            status="required", url="https://accounts.example/relinked"
        )

    async def test_keeps_a_bound_link_to_its_own_holder(self, desk: Desk) -> None:
        await desk.link(TASK, GMAIL, bound=True)

        assert await desk.book.authorize(SECOND, request()) == MintCoverage(
            status="mint", scopes=GMAIL
        )

    async def test_refuses_holders_the_relay_knows_no_work_of(self, desk: Desk) -> None:
        stranger = OAuthHolder(requester="mallory", id="task-9", provider=PROVIDER)

        with pytest.raises(
            AgentJamError, match="inbox executes no task or schedule task-9 for mallory"
        ):
            await desk.book.authorize(stranger, request())


class TestSeveralAccounts:
    async def test_lists_every_account_the_human_connected_and_leaves_the_pick_to_the_sdk(
        self, desk: Desk
    ) -> None:
        await desk.connect(TASK)
        await desk.connect(SECOND, account=OFFICE)
        another = TASK.model_copy(update={"id": "task-4"})

        assert await desk.book.list_accounts(TASK) == [
            GrantedAccount(account=ADA, scopes=GMAIL),
            GrantedAccount(account=OFFICE, scopes=GMAIL),
        ]
        assert await desk.book.authorize(another, request()) == MintCoverage(
            status="mint", scopes=GMAIL
        )

    async def test_pins_a_holder_to_the_account_it_picks_moving_it_off_the_other(
        self, desk: Desk
    ) -> None:
        await desk.connect(TASK)
        await desk.connect(SECOND, account=OFFICE)

        assert await desk.book.pin(TASK, "work", request()) == ReadyPin(status="ready")
        assert await desk.book.read_account(TASK) == OFFICE

    async def test_asks_to_widen_a_picked_accounts_grant_that_covers_too_little(
        self, desk: Desk
    ) -> None:
        await desk.connect(TASK)

        assert await desk.book.pin(SECOND, "ada", request(BOTH)) == MintPin(
            status="mint", scopes=BOTH, login_hint="ada@example.com"
        )
        assert await desk.book.pin(SECOND, "nobody", request()) == UnknownPin(
            status="unknown"
        )


class TestCallbacks:
    async def test_answers_a_link_already_connected_as_settled_and_one_never_minted_as_unknown(
        self, desk: Desk
    ) -> None:
        state = await desk.link()
        await desk.book.consume_link(PROVIDER, state)
        await desk.book.store_grant(issue(state))

        assert await desk.book.consume_link(PROVIDER, state) == SettledConsumption(
            status="settled"
        )
        assert await desk.book.consume_link(PROVIDER, "forged") == UnknownConsumption(
            status="unknown"
        )

    async def test_lets_a_callback_racing_anothers_exchange_wait_for_it_to_settle(
        self, desk: Desk
    ) -> None:
        state = await desk.link()
        await desk.book.consume_link(PROVIDER, state)

        racing = desk.book.consume_link(PROVIDER, state)
        await desk.book.store_grant(issue(state))

        assert await racing == SettledConsumption(status="settled")

    async def test_answers_a_link_opened_after_it_expired_as_expired_then_forgets_it(
        self, desk: Desk, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        state = await desk.link()
        later = grant_book.compute_now() + timedelta(hours=1)
        monkeypatch.setattr(grant_book, "compute_now", lambda: later)

        assert await desk.book.consume_link(PROVIDER, state) == ExpiredConsumption(
            status="expired"
        )
        assert await desk.book.consume_link(PROVIDER, state) == UnknownConsumption(
            status="unknown"
        )

    async def test_reopens_the_link_of_an_exchange_that_failed(
        self, desk: Desk
    ) -> None:
        state = await desk.link()
        await desk.book.consume_link(PROVIDER, state)

        assert await desk.book.abandon_link(PROVIDER, state) == ReopenedAbandonment(
            status="reopened", url=f"https://accounts.example/{state}"
        )
        assert isinstance(
            await desk.book.consume_link(PROVIDER, state), PendingConsumption
        )

    async def test_hands_back_the_holders_of_a_denied_link_and_refuses_a_state_it_never_kept(
        self, desk: Desk
    ) -> None:
        state = await desk.link()
        await desk.book.authorize(SECOND, request())

        assert await desk.book.deny_link(PROVIDER, state) == DeniedAuthorization(
            principal="alice@example.com", holders=[held(TASK), held(SECOND)]
        )
        with pytest.raises(UnknownStateError):
            await desk.book.deny_link(PROVIDER, "forged")


class TestTokens:
    async def test_leases_an_expired_tokens_refresh_to_one_holder_at_a_time(
        self, desk: Desk
    ) -> None:
        await desk.connect(TASK, tokens=EXPIRED)
        await desk.book.authorize(SECOND, request())

        assert await desk.book.lease_token(TASK, "default") == RefreshLease(
            status="refresh", refresh_token="refresh-0", version=1
        )
        assert isinstance(await desk.book.lease_token(SECOND, "default"), BusyLease)

    async def test_stores_a_refresh_only_at_the_version_it_was_leased_at_keeping_the_refresh_token(
        self, desk: Desk
    ) -> None:
        await desk.connect(TASK, tokens=EXPIRED)
        await desk.book.lease_token(TASK, "default")

        refreshed = {"default": Tokens(access_token="access-2")}
        stale = {"default": Tokens(access_token="access-3")}

        assert await desk.book.store_refreshed(TASK, 1, refreshed) is True
        assert await desk.book.store_refreshed(TASK, 1, stale) is False
        assert await desk.book.lease_token(TASK, "default") == FreshLease(
            status="fresh", access_token="access-2"
        )

    async def test_ends_a_lease_early_once_its_refresh_is_abandoned(
        self, desk: Desk
    ) -> None:
        await desk.connect(TASK, tokens=EXPIRED)
        await desk.book.lease_token(TASK, "default")

        await desk.book.abandon_lease(TASK, 1)

        assert isinstance(await desk.book.lease_token(TASK, "default"), RefreshLease)

    async def test_refuses_a_token_name_the_grant_doesnt_hold(self, desk: Desk) -> None:
        await desk.connect()

        with pytest.raises(
            AgentJamError, match='The google grant has no token named "user"'
        ):
            await desk.book.lease_token(TASK, "user")


class TestLosingAndEndingGrants:
    async def test_drops_a_lost_grant_and_tells_work_that_waits_on_its_human_apart_from_work_that_lost_access(
        self, desk: Desk
    ) -> None:
        await desk.connect()
        await desk.book.authorize(SECOND, request())

        assert await desk.book.report_lost(TASK, "invalid_grant") == ClosedGrant(
            principal="alice@example.com",
            holders=[held(TASK), held(SECOND)],
            account=ADA,
        )

        desk.work["alice"] = HeldWork(
            principal="alice@example.com", awaiting=["google"]
        )
        with pytest.raises(AccessRequiredError):
            await desk.book.lease_token(TASK, "default")

        desk.work["alice"] = HeldWork(principal="alice@example.com")
        with pytest.raises(ConnectionRevokedError):
            await desk.book.read_account(TASK)

    async def test_revokes_an_idle_grant_once_its_last_holder_is_released(
        self, desk: Desk
    ) -> None:
        await desk.connect()

        assert await desk.book.release(TASK) == ReleasedHolder(
            status="released",
            revoke=TokenRevocation(tokens=ACCESS, keep_shared=False),
        )
        assert await desk.book.list_accounts(SECOND) == []

    async def test_keeps_an_accounts_shared_tokens_while_another_human_still_connects_it(
        self, desk: Desk
    ) -> None:
        await desk.connect(TASK)
        await desk.connect(BOBS)

        released = await desk.book.release(TASK)

        assert released.revoke is not None
        assert released.revoke.keep_shared is True

    async def test_revokes_the_humans_grants_and_tells_the_executors_sessions_which_work_held_them(
        self, desk: Desk
    ) -> None:
        await desk.connect()
        revocation = TokenRevocation(tokens=ACCESS, keep_shared=False)

        assert await desk.book.revoke(PROVIDER, "alice@example.com") == RevokedGrant(
            revoke=revocation,
            holders=[held(TASK)],
            revoked=[
                RevokedAccountGrant(
                    revoke=revocation, holders=[held(TASK)], account=ADA
                )
            ],
        )
        assert desk.notices == [
            RevocationNotice(
                provider=PROVIDER,
                principal="alice@example.com",
                reason="inbox revoked its google access",
                holders=[held(TASK)],
            )
        ]

    async def test_revokes_only_the_grant_of_the_account_it_names(
        self, desk: Desk
    ) -> None:
        await desk.connect(TASK)
        await desk.connect(SECOND, account=OFFICE)

        await desk.book.revoke(PROVIDER, "alice@example.com", "work")

        assert await desk.book.list_accounts(TASK) == [
            GrantedAccount(account=ADA, scopes=GMAIL)
        ]
        assert await desk.book.read_account(TASK) == ADA

    async def test_revokes_every_humans_grant_of_an_account_the_provider_ended(
        self, desk: Desk
    ) -> None:
        await desk.connect(TASK)
        await desk.connect(BOBS)

        revoked = await desk.book.revoke_account(
            PROVIDER,
            AccountRevocation(id="ada", reason="The workspace uninstalled the app"),
        )

        assert [grant.principal for grant in revoked] == [
            "alice@example.com",
            "bob@example.com",
        ]
        assert await desk.book.list_holders(PROVIDER) == []


async def test_hands_a_completed_tasks_grants_to_the_subscription_it_starts(
    desk: Desk,
) -> None:
    await desk.connect()
    subscription = OAuthHolder(
        requester="alice", id="task-1:subscription", provider=PROVIDER
    )

    desk.book.hand_over(held(TASK), held(subscription))
    await desk.book.release(TASK)

    assert isinstance(await desk.book.lease_token(subscription, "default"), FreshLease)
    assert await desk.book.authorize(subscription, request()) == ReadyCoverage(
        status="ready"
    )
