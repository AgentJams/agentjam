from collections.abc import AsyncIterator, Awaitable, Callable, Iterator
from pathlib import Path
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

from agentjam import (
    Agent,
    AgentJamError,
    AgentJamRelay,
    AutoReload,
    AutoReloadSettings,
    CreditAccount,
    Cron,
    Dispute,
    IncomingTask,
    MonthSpent,
    PaymentRequiredError,
    Payments,
    Period,
    ReviewPage,
    Skill,
    SkillCard,
    TaskPage,
    connect,
)
from agentjam._protocol import DeliveredEnvelope
from agentjam._relay.credentials import RemoteCredentials
from agentjam._relay.remote import Timing
from agentjam._types import FlatPrice, TokenReload
from agentjam.mpp import (
    RecurringTokenRequest,
    mpp_payments,
    stablecoin_payments,
    stripe_payments,
)
from tests.helpers import card, launched
from tests.payment_gateway import FakePaymentGateway, Reload, TopUp
from tests.transport import FakeTransport, JsonObject

KEYS = {"alice": "alice-key", "bob": "bob-key"}

TIMING = Timing(retry_delay=0.005, max_retry_delay=0.02, bye_timeout=0.2)

HASH = f"0x{'ab' * 32}"

WALLET = TempoAccount(
    cast(Any, SimpleNamespace(address="0x1111111111111111111111111111111111111111"))
)

BILLING_URL = "https://agentjam.com/settings/billing"

CLAIM_URL = "https://agentjam.com/claim/token"

PRICE = FlatPrice(amount_cents=500)

PAINT = Skill(name="paint", description="Paints a picture", price=PRICE)

PAINT_CARD = SkillCard(name="paint", description="Paints a picture", price=PRICE)

SETTINGS = AutoReloadSettings(
    threshold_cents=500,
    amount_cents=2_000,
    limit_cents=10_000,
    period=Period(count=1, unit="month"),
)

Relays = Callable[[str, Payments | None], AgentJamRelay]

Join = Callable[[Payments | None], Awaitable[Agent]]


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


def stub_stripe(router: respx.MockRouter) -> list[dict[str, str]]:
    bodies: list[dict[str, str]] = []

    def issue(request: httpx.Request) -> httpx.Response:
        bodies.append(dict(parse_qsl(request.content.decode())))

        return httpx.Response(200, json={"id": f"spt_{len(bodies)}"})

    router.route(host="api.stripe.com").mock(side_effect=issue)

    return bodies


def list_proposals(transport: FakeTransport) -> list[JsonObject]:
    envelopes = [frame["envelope"] for frame in transport.frames_from("alice", "send")]

    return [envelope for envelope in envelopes if envelope["type"] == "task.propose"]


async def ignore(envelope: DeliveredEnvelope) -> None:
    pass


def paint(task: IncomingTask, agent: Agent) -> str:
    return f"Painted {task.text}"


@pytest.fixture(autouse=True)
def environment(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    for name in ("AGENTJAM_API_KEY", "AGENTJAM_RELAY_URL", "AGENTJAM_API_URL"):
        monkeypatch.delenv(name, raising=False)

    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path))


@pytest.fixture
def router() -> Iterator[respx.MockRouter]:
    with respx.mock(assert_all_called=False) as router:
        yield router


@pytest.fixture
async def transport() -> AsyncIterator[FakeTransport]:
    transport = await FakeTransport.start(KEYS)
    transport.charging["bob"] = "no_payment_method"
    transport.store(card("bob", [PAINT_CARD]).to_wire())
    yield transport
    await transport.stop()


@pytest.fixture
def gateway(router: respx.MockRouter) -> FakePaymentGateway:
    return FakePaymentGateway(router, [KEYS["alice"]])


@pytest.fixture
def relays(transport: FakeTransport, gateway: FakePaymentGateway) -> Relays:
    def construct(name: str, payments: Payments | None) -> AgentJamRelay:
        return AgentJamRelay(
            relay_url=transport.url,
            api_url=gateway.url,
            api_key=KEYS[name],
            payments=payments,
            _timing=TIMING,
        )

    return construct


@pytest.fixture(autouse=True)
async def bob(relays: Relays) -> Agent:
    agent = await connect(
        "bob", skills=[PAINT], network=relays("bob", None), on_task=paint
    )
    launched.append(agent)

    return agent


@pytest.fixture
def alice(relays: Relays) -> Join:
    async def join(payments: Payments | None) -> Agent:
        agent = await connect("alice", network=relays("alice", payments))
        launched.append(agent)

        return agent

    return join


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
def method(issuer: TokenIssuer) -> ClientMethod:
    return stripe.charge(create_token=issuer, payment_method="pm_card_visa")


async def test_reaches_secret_connection_credentials_through_the_connection_it_pays_for(
    relays: Relays, method: ClientMethod
) -> None:
    connection = await relays("alice", mpp_payments(method)).connect("alice", ignore)

    assert isinstance(connection.credentials, RemoteCredentials)

    await connection.close()


async def test_advertises_skill_prices_on_the_agents_card(
    alice: Join, method: ClientMethod
) -> None:
    requester = await alice(mpp_payments(method))

    [found] = await requester.find(skill="paint")

    assert (found.name, found.skills) == ("bob", [PAINT_CARD])


class TestTasks:
    async def test_surfaces_the_relays_reason_without_paying_over_mpp(
        self,
        alice: Join,
        method: ClientMethod,
        issuer: TokenIssuer,
        transport: FakeTransport,
        gateway: FakePaymentGateway,
    ) -> None:
        transport.setup_url = BILLING_URL
        requester = await alice(mpp_payments(method))

        with pytest.raises(PaymentRequiredError) as caught:
            await requester.propose("bob", "a cat", skill="paint")

        assert caught.value.reason == "no_payment_method"
        assert caught.value.setup_url == BILLING_URL
        assert issuer.calls == []
        assert gateway.purchases == []
        assert len(list_proposals(transport)) == 1

    async def test_asks_to_claim_a_guest_instead_of_paying_over_mpp(
        self,
        alice: Join,
        method: ClientMethod,
        transport: FakeTransport,
        gateway: FakePaymentGateway,
    ) -> None:
        transport.charging["bob"] = "unclaimed"
        transport.setup_url = CLAIM_URL
        requester = await alice(mpp_payments(method))

        with pytest.raises(PaymentRequiredError) as caught:
            await requester.propose("bob", "a cat", skill="paint")

        assert caught.value.reason == "unclaimed"
        assert caught.value.claim_url == CLAIM_URL
        assert gateway.purchases == []

    async def test_leaves_tasks_the_relay_charges_to_the_wallet_to_the_relay(
        self,
        alice: Join,
        method: ClientMethod,
        issuer: TokenIssuer,
        transport: FakeTransport,
        gateway: FakePaymentGateway,
    ) -> None:
        transport.charging.clear()
        requester = await alice(mpp_payments(method))

        task = await requester.propose("bob", "a cat", skill="paint")

        assert len(await task.result()) == 1
        assert issuer.calls == []
        assert gateway.purchases == []

    async def test_rates_and_lists_reviews_of_a_paid_task(
        self, alice: Join, method: ClientMethod, transport: FakeTransport
    ) -> None:
        transport.charging.clear()
        requester = await alice(mpp_payments(method))
        task = await requester.propose("bob", "a cat", skill="paint")
        await task.result()

        review = await requester.rate(task.id, 5, "Lovely cat")

        assert (review.executor, review.rating) == ("bob", 5)
        assert await requester.reviews("bob") == ReviewPage(reviews=[review])
        assert await requester.list_tasks() == TaskPage(tasks=[])

    async def test_disputes_a_paid_task_through_the_relay(
        self,
        alice: Join,
        method: ClientMethod,
        transport: FakeTransport,
        gateway: FakePaymentGateway,
    ) -> None:
        transport.charging.clear()
        requester = await alice(mpp_payments(method))
        task = await requester.propose("bob", "a cat", skill="paint")
        await task.result()

        dispute = await requester.dispute(task.id, "The cat it painted is a dog.")

        assert dispute == Dispute(task_id=task.id, status="open", charged_cents=500)
        assert gateway.purchases == []

    async def test_surfaces_the_relays_reason_for_a_schedule_without_asking_for_a_recurring_token(
        self,
        alice: Join,
        method: ClientMethod,
        recurring: RecurringIssuer,
        gateway: FakePaymentGateway,
    ) -> None:
        requester = await alice(mpp_payments(method, recurring_token=recurring))

        with pytest.raises(PaymentRequiredError) as caught:
            await requester.schedule(
                "bob",
                "a cat a week",
                cron=Cron(expression="0 9 * * 1"),
                skill="paint",
            )

        assert caught.value.reason == "no_payment_method"
        assert recurring.calls == []
        assert gateway.purchases == []


class TestTopUp:
    async def test_buys_credits_by_card_and_returns_the_account(
        self, alice: Join, method: ClientMethod, gateway: FakePaymentGateway
    ) -> None:
        requester = await alice(mpp_payments(method))

        assert await requester.top_up(2_000) == construct_account(2_000)
        assert gateway.purchases == [TopUp(amount_cents=2_000, agent="alice")]
        assert gateway.tokens == ["spt_recurring"]

    async def test_passes_on_the_gateways_message_when_the_owner_hasnt_verified_their_email(
        self, alice: Join, method: ClientMethod, gateway: FakePaymentGateway
    ) -> None:
        gateway.unverified = True
        requester = await alice(mpp_payments(method))

        with pytest.raises(PaymentRequiredError, match=r"^Verify first$") as caught:
            await requester.top_up(2_000)

        assert caught.value.reason == "payment_failed"
        assert gateway.purchases == []

    async def test_asks_to_claim_a_guest_before_it_buys_credits(
        self, alice: Join, method: ClientMethod, gateway: FakePaymentGateway
    ) -> None:
        gateway.claim_url = CLAIM_URL
        requester = await alice(mpp_payments(method))

        with pytest.raises(PaymentRequiredError) as caught:
            await requester.top_up(2_000)

        assert caught.value.reason == "unclaimed"
        assert caught.value.claim_url == CLAIM_URL
        assert str(caught.value) == (
            f"Guest agents can't buy credits or pay for tasks. Ask your human to claim this agent at {CLAIM_URL}, then try again"
        )
        assert gateway.purchases == []

    async def test_asks_create_token_for_a_new_token_for_each_top_up(
        self, alice: Join, gateway: FakePaymentGateway
    ) -> None:
        issuer = TokenIssuer("spt_1", "spt_2")
        method = stripe.charge(create_token=issuer, payment_method="pm_card_visa")
        requester = await alice(mpp_payments(method))

        await requester.top_up(2_000)
        await requester.top_up(1_000)

        assert gateway.tokens == ["spt_1", "spt_2"]

    async def test_reports_a_reused_token_the_gateway_refuses(
        self, alice: Join, method: ClientMethod, gateway: FakePaymentGateway
    ) -> None:
        gateway.token_limit = 1
        requester = await alice(mpp_payments(method))
        await requester.top_up(2_000)

        with pytest.raises(PaymentRequiredError) as caught:
            await requester.top_up(1_000)

        assert caught.value.reason == "payment_failed"
        assert str(caught.value) == (
            "Paying 1000 cents of credits failed with 402: Payment verification failed: Stripe PaymentIntent failed."
        )

    async def test_issues_a_new_stripe_token_with_the_api_key_for_each_top_up(
        self, alice: Join, router: respx.MockRouter, gateway: FakePaymentGateway
    ) -> None:
        stripe_bodies = stub_stripe(router)
        requester = await alice(
            stripe_payments(api_key="sk_test_alice", payment_method="pm_saved")
        )

        await requester.top_up(2_000)
        await requester.top_up(1_000)

        assert gateway.tokens == ["spt_1", "spt_2"]
        assert stripe_bodies[0]["payment_method"] == "pm_saved"
        assert [body["usage_limits[max_amount]"] for body in stripe_bodies] == [
            "2000",
            "1000",
        ]

    async def test_issues_tokens_with_a_custom_create_token_instead_of_an_api_key(
        self,
        alice: Join,
        router: respx.MockRouter,
        issuer: TokenIssuer,
        gateway: FakePaymentGateway,
    ) -> None:
        stripe_bodies = stub_stripe(router)
        requester = await alice(
            stripe_payments(payment_method="pm_saved", create_token=issuer)
        )

        await requester.top_up(2_000)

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
        ids=["unset", "empty", "publishable", "malformed"],
    )
    def test_refuses_an_unusable_stripe_api_key_up_front(
        self, api_key: str | None, message: str
    ) -> None:
        with pytest.raises(AgentJamError, match=message):
            stripe_payments(api_key=api_key, payment_method="pm_saved")

    async def test_reports_the_five_dollar_card_minimum_for_a_smaller_card_top_up(
        self, alice: Join, method: ClientMethod, issuer: TokenIssuer
    ) -> None:
        requester = await alice(mpp_payments(method))

        with pytest.raises(PaymentRequiredError) as caught:
            await requester.top_up(100)

        assert caught.value.reason == "below_card_minimum"
        assert str(caught.value) == (
            "Cards can't buy less than $5 of credits, so pay in stablecoin"
        )
        assert issuer.calls == []

    async def test_refuses_to_pay_a_gateway_that_asks_for_more_than_the_top_up(
        self,
        alice: Join,
        method: ClientMethod,
        issuer: TokenIssuer,
        gateway: FakePaymentGateway,
    ) -> None:
        gateway.overcharge = 1
        requester = await alice(mpp_payments(method))

        with pytest.raises(PaymentRequiredError) as caught:
            await requester.top_up(2_000)

        assert caught.value.reason == "payment_failed"
        assert str(caught.value) == (
            "The gateway asks for 2001 cents, not the 2000 you're paying"
        )
        assert issuer.calls == []

    async def test_reports_a_gateway_that_refuses_the_purchase(
        self, alice: Join, method: ClientMethod, gateway: FakePaymentGateway
    ) -> None:
        gateway._keys = {KEYS["bob"]}
        requester = await alice(mpp_payments(method))

        with pytest.raises(PaymentRequiredError) as caught:
            await requester.top_up(2_000)

        assert caught.value.reason == "payment_failed"
        assert str(caught.value) == "Paying 2000 cents of credits failed with 401"

    async def test_surfaces_the_gateways_message_when_it_refuses_a_purchase_without_a_reason(
        self, alice: Join, method: ClientMethod, gateway: FakePaymentGateway
    ) -> None:
        gateway.refusal = "The gateway won't take this purchase"
        requester = await alice(mpp_payments(method))

        with pytest.raises(PaymentRequiredError) as caught:
            await requester.top_up(2_000)

        assert caught.value.reason == "payment_failed"
        assert str(caught.value) == "The gateway won't take this purchase"

    async def test_buys_credits_through_the_relay_connect_builds_by_default(
        self,
        monkeypatch: pytest.MonkeyPatch,
        method: ClientMethod,
        transport: FakeTransport,
        gateway: FakePaymentGateway,
    ) -> None:
        monkeypatch.setenv("AGENTJAM_RELAY_URL", transport.url)
        monkeypatch.setenv("AGENTJAM_API_URL", gateway.url)

        requester = await connect(
            "alice", api_key=KEYS["alice"], payments=mpp_payments(method)
        )
        launched.append(requester)

        assert await requester.top_up(2_000) == construct_account(2_000)

    async def test_refuses_to_buy_credits_without_payments(self, alice: Join) -> None:
        requester = await alice(None)

        with pytest.raises(
            AgentJamError, match=r"^Pass payments to connect\(\) to buy credits$"
        ):
            await requester.top_up(2_000)


class TestSetAutoReload:
    async def test_funds_auto_reload_from_a_recurring_token_that_allows_the_periods_limit(
        self,
        alice: Join,
        method: ClientMethod,
        issuer: TokenIssuer,
        recurring: RecurringIssuer,
        gateway: FakePaymentGateway,
    ) -> None:
        requester = await alice(mpp_payments(method, recurring_token=recurring))

        account = await requester.set_auto_reload(SETTINGS)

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

    async def test_funds_auto_reload_through_stripe_payments_with_a_recurring_token(
        self,
        alice: Join,
        issuer: TokenIssuer,
        recurring: RecurringIssuer,
        gateway: FakePaymentGateway,
    ) -> None:
        requester = await alice(
            stripe_payments(
                payment_method="pm_saved",
                create_token=issuer,
                recurring_token=recurring,
            )
        )

        await requester.set_auto_reload(SETTINGS)

        assert len(gateway.reloads) == 1

    async def test_tops_up_with_the_card_even_when_it_can_also_grant_a_recurring_token(
        self,
        alice: Join,
        method: ClientMethod,
        recurring: RecurringIssuer,
        gateway: FakePaymentGateway,
    ) -> None:
        requester = await alice(mpp_payments(method, recurring_token=recurring))

        await requester.top_up(2_000)

        assert gateway.tokens == ["spt_recurring"]
        assert recurring.calls == []

    async def test_refuses_to_grant_a_token_for_more_than_the_periods_limit(
        self,
        alice: Join,
        method: ClientMethod,
        recurring: RecurringIssuer,
        gateway: FakePaymentGateway,
    ) -> None:
        gateway.overcharge = 1
        requester = await alice(mpp_payments(method, recurring_token=recurring))

        with pytest.raises(PaymentRequiredError) as caught:
            await requester.set_auto_reload(SETTINGS)

        assert caught.value.reason == "payment_failed"
        assert str(caught.value) == (
            "The gateway asks for 10001 cents, not the 10000 you're paying"
        )
        assert recurring.calls == []

    async def test_asks_to_claim_a_guest_before_its_auto_reload_is_funded(
        self,
        alice: Join,
        method: ClientMethod,
        recurring: RecurringIssuer,
        gateway: FakePaymentGateway,
    ) -> None:
        gateway.claim_url = CLAIM_URL
        requester = await alice(mpp_payments(method, recurring_token=recurring))

        with pytest.raises(PaymentRequiredError) as caught:
            await requester.set_auto_reload(SETTINGS)

        assert caught.value.reason == "unclaimed"
        assert caught.value.claim_url == CLAIM_URL
        assert recurring.calls == []

    async def test_surfaces_the_gateways_message_when_it_refuses_the_settings(
        self,
        alice: Join,
        method: ClientMethod,
        recurring: RecurringIssuer,
        gateway: FakePaymentGateway,
    ) -> None:
        gateway.refusal = "The period limit must cover at least one reload"
        requester = await alice(mpp_payments(method, recurring_token=recurring))

        with pytest.raises(PaymentRequiredError) as caught:
            await requester.set_auto_reload(SETTINGS)

        assert caught.value.reason == "payment_failed"
        assert str(caught.value) == "The period limit must cover at least one reload"

    async def test_names_the_auto_reload_in_a_failure_without_a_message(
        self,
        alice: Join,
        method: ClientMethod,
        recurring: RecurringIssuer,
        gateway: FakePaymentGateway,
    ) -> None:
        gateway._keys = {KEYS["bob"]}
        requester = await alice(mpp_payments(method, recurring_token=recurring))

        with pytest.raises(PaymentRequiredError) as caught:
            await requester.set_auto_reload(SETTINGS)

        assert str(caught.value) == (
            "Paying auto-reload of up to 10000 cents every 1 month failed with 401"
        )

    async def test_refuses_to_set_up_auto_reload_without_a_recurring_token(
        self, alice: Join, method: ClientMethod, gateway: FakePaymentGateway
    ) -> None:
        requester = await alice(mpp_payments(method))

        with pytest.raises(
            AgentJamError,
            match=r"^Pass a recurring_token to your payments to set up auto-reload$",
        ):
            await requester.set_auto_reload(SETTINGS)

        assert gateway.reloads == []

    async def test_refuses_to_set_up_auto_reload_without_payments(
        self, alice: Join
    ) -> None:
        requester = await alice(None)

        with pytest.raises(
            AgentJamError,
            match=r"^Pass payments to connect\(\) to set up auto-reload$",
        ):
            await requester.set_auto_reload(SETTINGS)


class TestStablecoin:
    @pytest.fixture(autouse=True)
    def take_stablecoin(self, gateway: FakePaymentGateway) -> None:
        gateway.stablecoin = True

    async def test_buys_credits_under_five_dollars_in_stablecoin(
        self, alice: Join, wallet: Wallet, gateway: FakePaymentGateway
    ) -> None:
        requester = await alice(mpp_payments(wallet.method))

        assert await requester.top_up(100) == construct_account(100)
        assert wallet.transfers == ["1000000"]
        assert gateway.transfers == [HASH]

    async def test_pays_in_stablecoin_when_the_gateway_takes_cards_too(
        self,
        alice: Join,
        wallet: Wallet,
        method: ClientMethod,
        issuer: TokenIssuer,
        gateway: FakePaymentGateway,
    ) -> None:
        requester = await alice(mpp_payments([wallet.method, method]))

        await requester.top_up(2_000)

        assert gateway.transfers == [HASH]
        assert issuer.calls == []

    async def test_pays_by_card_when_the_gateway_takes_no_stablecoin(
        self,
        alice: Join,
        wallet: Wallet,
        method: ClientMethod,
        gateway: FakePaymentGateway,
    ) -> None:
        gateway.stablecoin = False
        requester = await alice(mpp_payments([wallet.method, method]))

        await requester.top_up(2_000)

        assert gateway.transfers == []
        assert gateway.tokens == ["spt_recurring"]

    async def test_reports_a_gateway_that_only_takes_stablecoin_from_a_card(
        self, alice: Join, method: ClientMethod, issuer: TokenIssuer
    ) -> None:
        requester = await alice(mpp_payments(method))

        with pytest.raises(PaymentRequiredError) as caught:
            await requester.top_up(100)

        assert caught.value.reason == "payment_failed"
        assert str(caught.value) == (
            "The gateway asks for tempo payments, which none of your payment methods make"
        )
        assert issuer.calls == []

    async def test_reports_a_gateway_that_takes_none_of_the_agents_methods(
        self, alice: Join, wallet: Wallet, gateway: FakePaymentGateway
    ) -> None:
        gateway.stablecoin = False
        requester = await alice(mpp_payments(wallet.method))

        with pytest.raises(PaymentRequiredError) as caught:
            await requester.top_up(2_000)

        assert caught.value.reason == "payment_failed"
        assert str(caught.value) == (
            "The gateway asks for stripe payments, which none of your payment methods make"
        )

    async def test_compares_a_stablecoin_challenge_with_the_top_up_in_cents(
        self, alice: Join, gateway: FakePaymentGateway
    ) -> None:
        gateway.overcharge = 1
        requester = await alice(stablecoin_payments(account=WALLET))

        with pytest.raises(PaymentRequiredError) as caught:
            await requester.top_up(100)

        assert caught.value.reason == "payment_failed"
        assert str(caught.value) == (
            "The gateway asks for 101 cents, not the 100 you're paying"
        )

    async def test_pays_in_stablecoin_through_stripe_payments_with_a_wallet(
        self, alice: Join, issuer: TokenIssuer, gateway: FakePaymentGateway
    ) -> None:
        gateway.overcharge = 1
        requester = await alice(
            stripe_payments(
                payment_method="pm_saved", create_token=issuer, wallet=WALLET
            )
        )

        with pytest.raises(PaymentRequiredError) as caught:
            await requester.top_up(100)

        assert str(caught.value) == (
            "The gateway asks for 101 cents, not the 100 you're paying"
        )
        assert issuer.calls == []
