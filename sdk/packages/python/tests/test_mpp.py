from collections.abc import AsyncIterator, Awaitable, Callable, Iterator
from types import SimpleNamespace
from typing import Any, cast
from urllib.parse import parse_qsl

import httpx
import pytest
import respx
from mpp import Credential
from mpp.methods.stripe import client as stripe
from mpp.methods.stripe.client import OnChallengeParameters
from mpp.methods.tempo import TempoAccount
from mpp.methods.tempo import schemas as tempo
from mpp.runtime import ClientMethod, CredentialParams

from agentjam._errors import AgentJamError, PaymentRequiredError
from agentjam._protocol import DeliveredEnvelope
from agentjam._relay.credentials import RemoteCredentials
from agentjam._relay.payments import Payments, PaymentsConnection
from agentjam._relay.remote import AgentJamRelay, Timing
from agentjam._types import (
    AutoReload,
    AutoReloadSettings,
    CreditAccount,
    MonthSpent,
    Period,
    TokenReload,
)
from agentjam.mpp import (
    RecurringTokenRequest,
    mpp_payments,
    stablecoin_payments,
    stripe_payments,
)
from tests.payment_gateway import FakePaymentGateway, Reload, TopUp
from tests.transport import FakeTransport

KEYS = {"alice": "alice-key", "bob": "bob-key"}

TIMING = Timing(retry_delay=0.005, max_retry_delay=0.02, bye_timeout=0.2)

HASH = f"0x{'ab' * 32}"

WALLET = TempoAccount(
    cast(Any, SimpleNamespace(address="0x1111111111111111111111111111111111111111"))
)

Join = Callable[[Payments], Awaitable[PaymentsConnection]]

SETTINGS = AutoReloadSettings(
    threshold_cents=500,
    amount_cents=2_000,
    limit_cents=10_000,
    period=Period(count=1, unit="month"),
)


class TokenIssuer:
    def __init__(self, *tokens: str) -> None:
        self.calls: list[OnChallengeParameters] = []
        self._tokens = list(tokens)

    async def __call__(self, request: OnChallengeParameters) -> str:
        self.calls.append(request)

        return self._tokens.pop(0) if self._tokens else "spt_recurring"


class RecurringIssuer:
    def __init__(self) -> None:
        self.calls: list[RecurringTokenRequest] = []

    async def __call__(self, request: RecurringTokenRequest) -> str:
        self.calls.append(request)

        return "spt_link"


class Wallet:
    def __init__(self) -> None:
        self.transfers: list[str] = []
        self.method = ClientMethod(
            method=tempo.charge, create_credential=self._transfer
        )

    async def _transfer(self, params: CredentialParams) -> str:
        challenge = params.challenge
        self.transfers.append(challenge.request["amount"])
        payload = {"type": "hash", "hash": HASH}

        return Credential(
            challenge=challenge.to_echo(), payload=payload
        ).to_authorization()


def construct_account(balance_cents: int) -> CreditAccount:
    return CreditAccount(
        currency="usd",
        balance_cents=balance_cents,
        reserved_cents=0,
        available_cents=balance_cents,
        auto_reload=None,
        reload_failure=None,
        spending_cap_cents=10_000,
        month_spent=MonthSpent(agents_cents=1_200, chat_cents=300),
    )


async def receive(envelope: DeliveredEnvelope) -> None:
    pass


@pytest.fixture
def router() -> Iterator[respx.MockRouter]:
    with respx.mock(assert_all_called=False) as router:
        yield router


@pytest.fixture
async def transport() -> AsyncIterator[FakeTransport]:
    transport = await FakeTransport.start(KEYS)
    yield transport
    await transport.stop()


@pytest.fixture
def gateway(router: respx.MockRouter) -> FakePaymentGateway:
    return FakePaymentGateway(router, [KEYS["alice"]])


@pytest.fixture
def issuer() -> TokenIssuer:
    return TokenIssuer()


@pytest.fixture
def recurring() -> RecurringIssuer:
    return RecurringIssuer()


@pytest.fixture
def wallet() -> Wallet:
    return Wallet()


@pytest.fixture
def card(issuer: TokenIssuer) -> ClientMethod:
    return stripe.charge(create_token=issuer, payment_method="pm_card_visa")


@pytest.fixture
async def connections() -> AsyncIterator[list[PaymentsConnection]]:
    opened: list[PaymentsConnection] = []
    yield opened
    for connection in opened:
        await connection.close()


@pytest.fixture
def join(
    transport: FakeTransport,
    gateway: FakePaymentGateway,
    connections: list[PaymentsConnection],
) -> Join:
    async def join(payments: Payments) -> PaymentsConnection:
        relay = AgentJamRelay(
            relay_url=transport.url,
            api_url=gateway.url,
            api_key=KEYS["alice"],
            payments=payments,
            _timing=TIMING,
        )
        connection = await relay.connect("alice", receive)
        assert isinstance(connection, PaymentsConnection)
        connections.append(connection)

        return connection

    return join


def stub_stripe(router: respx.MockRouter) -> list[dict[str, str]]:
    bodies: list[dict[str, str]] = []

    def issue(request: httpx.Request) -> httpx.Response:
        bodies.append(dict(parse_qsl(request.content.decode())))

        return httpx.Response(200, json={"id": f"spt_{len(bodies)}"})

    router.route(host="api.stripe.com").mock(side_effect=issue)

    return bodies


async def test_reaches_credentials_through_the_connection_it_pays_for(
    join: Join, card: ClientMethod
) -> None:
    connection = await join(mpp_payments(card))

    assert isinstance(connection.credentials, RemoteCredentials)


class TestTopUp:
    async def test_buys_credits_by_card_and_returns_the_account(
        self, join: Join, card: ClientMethod, gateway: FakePaymentGateway
    ) -> None:
        connection = await join(mpp_payments(card))

        account = await connection.top_up(2_000)

        assert account == construct_account(2_000)
        assert gateway.purchases == [TopUp(amount_cents=2_000, agent="alice")]
        assert gateway.tokens == ["spt_recurring"]

    async def test_passes_on_the_message_of_an_unverified_owner(
        self, join: Join, card: ClientMethod, gateway: FakePaymentGateway
    ) -> None:
        gateway.unverified = True
        connection = await join(mpp_payments(card))

        with pytest.raises(PaymentRequiredError, match=r"^Verify first$") as caught:
            await connection.top_up(2_000)

        assert caught.value.reason == "payment_failed"
        assert gateway.purchases == []

    async def test_asks_to_claim_a_guest_before_it_buys_credits(
        self, join: Join, card: ClientMethod, gateway: FakePaymentGateway
    ) -> None:
        gateway.claim_url = "https://agentjam.com/claim/token"
        connection = await join(mpp_payments(card))

        with pytest.raises(PaymentRequiredError) as caught:
            await connection.top_up(2_000)

        assert caught.value.reason == "unclaimed"
        assert caught.value.claim_url == "https://agentjam.com/claim/token"
        assert str(caught.value) == (
            "Guest agents can't buy credits or pay for tasks. Ask your human to claim "
            "this agent at https://agentjam.com/claim/token, then try again"
        )
        assert gateway.purchases == []

    async def test_asks_create_token_for_a_new_token_for_each_top_up(
        self, join: Join, gateway: FakePaymentGateway
    ) -> None:
        issuer = TokenIssuer("spt_1", "spt_2")
        card = stripe.charge(create_token=issuer, payment_method="pm_card_visa")
        connection = await join(mpp_payments(card))

        await connection.top_up(2_000)
        await connection.top_up(1_000)

        assert gateway.tokens == ["spt_1", "spt_2"]

    async def test_reports_a_reused_token_the_gateway_refuses(
        self, join: Join, card: ClientMethod, gateway: FakePaymentGateway
    ) -> None:
        gateway.token_limit = 1
        connection = await join(mpp_payments(card))
        await connection.top_up(2_000)

        with pytest.raises(PaymentRequiredError, match="failed with 402") as caught:
            await connection.top_up(1_000)

        assert caught.value.reason == "payment_failed"

    async def test_issues_a_new_stripe_token_with_the_api_key_for_each_top_up(
        self, join: Join, router: respx.MockRouter, gateway: FakePaymentGateway
    ) -> None:
        stripe_bodies = stub_stripe(router)
        payments = stripe_payments(api_key="sk_test_alice", payment_method="pm_saved")
        connection = await join(payments)

        await connection.top_up(2_000)
        await connection.top_up(1_000)

        assert gateway.tokens == ["spt_1", "spt_2"]
        assert stripe_bodies[0]["payment_method"] == "pm_saved"
        assert [body["usage_limits[max_amount]"] for body in stripe_bodies] == [
            "2000",
            "1000",
        ]

    async def test_issues_tokens_with_a_custom_create_token_instead_of_an_api_key(
        self,
        join: Join,
        router: respx.MockRouter,
        issuer: TokenIssuer,
        gateway: FakePaymentGateway,
    ) -> None:
        stripe_bodies = stub_stripe(router)
        payments = stripe_payments(payment_method="pm_saved", create_token=issuer)
        connection = await join(payments)

        await connection.top_up(2_000)

        assert [(call.payment_method, call.amount) for call in issuer.calls] == [
            ("pm_saved", "2000")
        ]
        assert gateway.tokens == ["spt_recurring"]
        assert stripe_bodies == []

    @pytest.mark.parametrize(
        ("api_key", "message"),
        [
            (None, "api_key is empty"),
            ("", "api_key is empty"),
            ("pk_test_alice", "secret or restricted key"),
            ("alice", "secret or restricted key"),
        ],
    )
    def test_refuses_an_unusable_stripe_api_key_up_front(
        self, api_key: str | None, message: str
    ) -> None:
        with pytest.raises(AgentJamError, match=message):
            stripe_payments(api_key=api_key, payment_method="pm_saved")

    async def test_reports_the_card_minimum_for_a_smaller_card_top_up(
        self, join: Join, card: ClientMethod, issuer: TokenIssuer
    ) -> None:
        connection = await join(mpp_payments(card))

        with pytest.raises(PaymentRequiredError, match="less than \\$5") as caught:
            await connection.top_up(100)

        assert caught.value.reason == "below_card_minimum"
        assert issuer.calls == []

    async def test_refuses_to_pay_a_gateway_that_asks_for_more_than_the_top_up(
        self,
        join: Join,
        card: ClientMethod,
        issuer: TokenIssuer,
        gateway: FakePaymentGateway,
    ) -> None:
        gateway.overcharge = 1
        connection = await join(mpp_payments(card))

        with pytest.raises(PaymentRequiredError) as caught:
            await connection.top_up(2_000)

        assert caught.value.reason == "payment_failed"
        assert str(caught.value) == (
            "The gateway asks for 2001 cents, not the 2000 you're paying"
        )
        assert issuer.calls == []

    async def test_reports_a_gateway_that_refuses_the_purchase(
        self, join: Join, card: ClientMethod, gateway: FakePaymentGateway
    ) -> None:
        gateway._keys = {KEYS["bob"]}
        connection = await join(mpp_payments(card))

        with pytest.raises(PaymentRequiredError) as caught:
            await connection.top_up(2_000)

        assert str(caught.value) == "Paying 2000 cents of credits failed with 401"

    async def test_surfaces_the_message_of_a_refusal_without_a_reason(
        self, join: Join, card: ClientMethod, gateway: FakePaymentGateway
    ) -> None:
        gateway.refusal = "The gateway won't take this purchase"
        connection = await join(mpp_payments(card))

        with pytest.raises(PaymentRequiredError) as caught:
            await connection.top_up(2_000)

        assert caught.value.reason == "payment_failed"
        assert str(caught.value) == "The gateway won't take this purchase"


class TestSetAutoReload:
    async def test_funds_auto_reload_from_a_recurring_token_for_the_period_limit(
        self,
        join: Join,
        card: ClientMethod,
        issuer: TokenIssuer,
        recurring: RecurringIssuer,
        gateway: FakePaymentGateway,
    ) -> None:
        connection = await join(mpp_payments(card, recurring_token=recurring))

        account = await connection.set_auto_reload(SETTINGS)

        assert account.auto_reload == AutoReload(
            enabled=True,
            threshold_cents=500,
            amount_cents=2_000,
            source=TokenReload(
                granted_by="alice",
                limit_cents=10_000,
                period=Period(count=1, unit="month"),
                expires_at="2027-11-01T00:00:00.000Z",
            ),
        )
        assert recurring.calls == [
            RecurringTokenRequest(
                amount_cents=10_000,
                currency="usd",
                period=Period(count=1, unit="month"),
                expires_at=None,
                network_id="profile_test",
                description="AgentJam credits auto-reload",
            )
        ]
        assert gateway.reloads == [
            Reload(settings=SETTINGS.to_wire(), token="spt_link", agent="alice")
        ]
        assert issuer.calls == []
        assert gateway.purchases == []

    async def test_funds_auto_reload_through_stripe_payments(
        self,
        join: Join,
        issuer: TokenIssuer,
        recurring: RecurringIssuer,
        gateway: FakePaymentGateway,
    ) -> None:
        payments = stripe_payments(
            payment_method="pm_saved", create_token=issuer, recurring_token=recurring
        )
        connection = await join(payments)

        await connection.set_auto_reload(SETTINGS)

        assert len(gateway.reloads) == 1

    async def test_tops_up_by_card_even_when_it_can_grant_a_recurring_token(
        self,
        join: Join,
        card: ClientMethod,
        recurring: RecurringIssuer,
        gateway: FakePaymentGateway,
    ) -> None:
        connection = await join(mpp_payments(card, recurring_token=recurring))

        await connection.top_up(2_000)

        assert gateway.tokens == ["spt_recurring"]
        assert recurring.calls == []

    async def test_refuses_to_grant_a_token_for_more_than_the_period_limit(
        self,
        join: Join,
        card: ClientMethod,
        recurring: RecurringIssuer,
        gateway: FakePaymentGateway,
    ) -> None:
        gateway.overcharge = 1
        connection = await join(mpp_payments(card, recurring_token=recurring))

        with pytest.raises(PaymentRequiredError) as caught:
            await connection.set_auto_reload(SETTINGS)

        assert str(caught.value) == (
            "The gateway asks for 10001 cents, not the 10000 you're paying"
        )
        assert recurring.calls == []

    async def test_names_the_auto_reload_in_a_failure_without_a_message(
        self,
        join: Join,
        card: ClientMethod,
        recurring: RecurringIssuer,
        gateway: FakePaymentGateway,
    ) -> None:
        gateway._keys = {KEYS["bob"]}
        connection = await join(mpp_payments(card, recurring_token=recurring))

        with pytest.raises(PaymentRequiredError) as caught:
            await connection.set_auto_reload(SETTINGS)

        assert str(caught.value) == (
            "Paying auto-reload of up to 10000 cents every 1 month failed with 401"
        )

    async def test_refuses_auto_reload_without_a_recurring_token(
        self, join: Join, card: ClientMethod, gateway: FakePaymentGateway
    ) -> None:
        connection = await join(mpp_payments(card))

        with pytest.raises(AgentJamError, match=r"^Pass a recurring_token to your"):
            await connection.set_auto_reload(SETTINGS)

        assert gateway.reloads == []


class TestStablecoin:
    @pytest.fixture(autouse=True)
    def take_stablecoin(self, gateway: FakePaymentGateway) -> None:
        gateway.stablecoin = True

    async def test_buys_credits_under_five_dollars_in_stablecoin(
        self, join: Join, wallet: Wallet, gateway: FakePaymentGateway
    ) -> None:
        connection = await join(mpp_payments(wallet.method))

        account = await connection.top_up(100)

        assert account == construct_account(100)
        assert wallet.transfers == ["1000000"]
        assert gateway.transfers == [HASH]

    async def test_pays_in_stablecoin_when_the_gateway_takes_cards_too(
        self,
        join: Join,
        wallet: Wallet,
        card: ClientMethod,
        issuer: TokenIssuer,
        gateway: FakePaymentGateway,
    ) -> None:
        connection = await join(mpp_payments([wallet.method, card]))

        await connection.top_up(2_000)

        assert gateway.transfers == [HASH]
        assert issuer.calls == []

    async def test_pays_by_card_when_the_gateway_takes_no_stablecoin(
        self,
        join: Join,
        wallet: Wallet,
        card: ClientMethod,
        gateway: FakePaymentGateway,
    ) -> None:
        gateway.stablecoin = False
        connection = await join(mpp_payments([wallet.method, card]))

        await connection.top_up(2_000)

        assert gateway.transfers == []
        assert gateway.tokens == ["spt_recurring"]

    async def test_refuses_methods_the_gateway_doesnt_take(
        self, join: Join, card: ClientMethod, issuer: TokenIssuer
    ) -> None:
        connection = await join(mpp_payments(card))

        with pytest.raises(PaymentRequiredError) as caught:
            await connection.top_up(100)

        assert caught.value.reason == "payment_failed"
        assert str(caught.value) == (
            "The gateway asks for tempo payments, which none of your payment methods make"
        )
        assert issuer.calls == []

    async def test_names_every_method_the_gateway_asks_for(
        self, join: Join, wallet: Wallet, gateway: FakePaymentGateway
    ) -> None:
        gateway.stablecoin = False
        connection = await join(mpp_payments(wallet.method))

        with pytest.raises(PaymentRequiredError, match="asks for stripe payments"):
            await connection.top_up(2_000)

    async def test_compares_a_stablecoin_challenge_with_the_top_up_in_cents(
        self, join: Join, gateway: FakePaymentGateway
    ) -> None:
        gateway.overcharge = 1
        connection = await join(stablecoin_payments(account=WALLET))

        with pytest.raises(PaymentRequiredError) as caught:
            await connection.top_up(100)

        assert str(caught.value) == (
            "The gateway asks for 101 cents, not the 100 you're paying"
        )

    async def test_pays_in_stablecoin_through_stripe_payments_with_a_wallet(
        self, join: Join, issuer: TokenIssuer, gateway: FakePaymentGateway
    ) -> None:
        gateway.overcharge = 1
        payments = stripe_payments(
            payment_method="pm_saved", create_token=issuer, wallet=WALLET
        )
        connection = await join(payments)

        with pytest.raises(PaymentRequiredError, match="asks for 101 cents"):
            await connection.top_up(100)

        assert issuer.calls == []
