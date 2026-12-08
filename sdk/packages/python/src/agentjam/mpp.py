"""Payments that buy AgentJam credits over MPP, for the `payments` option of `connect()`.

Requires the `mpp` extra: `pip install "agentjam[mpp]"`.
"""

from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal
from typing import Literal

import httpx
from mpp import Challenge, Credential
from mpp.client import PaymentTransport
from mpp.errors import NoMethodFoundError
from mpp.methods import Method
from mpp.methods.stripe import client as stripe
from mpp.methods.tempo import TempoAccount
from mpp.methods.tempo import client as tempo
from mpp.runtime import ChallengeCandidate, ClientMethod, CredentialParams

from agentjam._errors import PaymentRequiredError
from agentjam._models import WireModel
from agentjam._relay.payments import Pay, Payments
from agentjam._stripe import CreateToken, issue_token
from agentjam._types import Period

__all__ = [
    "CreateToken",
    "RecurringToken",
    "RecurringTokenRequest",
    "StablecoinWallet",
    "mpp_payments",
    "stablecoin_payments",
    "stripe_payments",
]

StablecoinWallet = TempoAccount
"""A Tempo account that holds USD stablecoin, such as from `TempoAccount.from_key()`."""


@dataclass(frozen=True, kw_only=True)
class RecurringTokenRequest:
    """What a recurring token must allow to reload the AgentJam Wallet."""

    amount_cents: int
    """The most one period may charge, in cents."""
    currency: str
    """The currency the token charges in."""
    period: Period
    """How often the token's allowance resets."""
    expires_at: datetime | None
    """When the token stops being charged, if it ever does."""
    network_id: str
    """The Stripe network business profile the token must be granted to."""
    description: str | None
    """What the token pays for, shown to the payer."""


RecurringToken = Callable[[RecurringTokenRequest], Awaitable[str]]
"""Issues a recurring Stripe shared payment token, such as through Link, and returns its id."""


class _SubscriptionDetails(WireModel):
    network_id: str


class _SubscriptionRequest(WireModel):
    amount: str
    currency: str
    period_count: str
    period_unit: Literal["day", "week", "month"]
    subscription_expires: str | None = None
    method_details: _SubscriptionDetails


class _SubscriptionPayload(WireModel):
    spt: str


_subscription: Method[_SubscriptionRequest, _SubscriptionPayload] = Method(
    name="stripe",
    intent="subscription",
    request_model=_SubscriptionRequest,
    payload_model=_SubscriptionPayload,
)


def _construct_subscriber(recurring_token: RecurringToken) -> ClientMethod:
    async def create_credential(params: CredentialParams) -> str:
        challenge = params.challenge
        request = _SubscriptionRequest.model_validate(challenge.request)
        expires = request.subscription_expires
        spt = await recurring_token(
            RecurringTokenRequest(
                amount_cents=int(request.amount),
                currency=request.currency,
                period=Period(
                    count=int(request.period_count), unit=request.period_unit
                ),
                expires_at=datetime.fromisoformat(expires) if expires else None,
                network_id=request.method_details.network_id,
                description=challenge.description,
            )
        )

        return Credential(
            challenge=challenge.to_echo(), payload={"spt": spt}
        ).to_authorization()

    return ClientMethod(method=_subscription, create_credential=create_credential)


# Invariant: Tempo amounts are base units of a 6-decimal USD stablecoin, and Stripe amounts are cents.
def _compute_cents(challenge: Challenge) -> Decimal:
    amount = Decimal(str(challenge.request["amount"]))

    return amount / 10_000 if challenge.method == "tempo" else amount


def _construct_unpayable_error(offered: Sequence[Challenge]) -> PaymentRequiredError:
    kinds = ", ".join(dict.fromkeys(challenge.method for challenge in offered))

    return PaymentRequiredError(
        "payment_failed",
        f"The gateway asks for {kinds} payments, which none of your payment methods make",
    )


def _check_price(
    candidates: Sequence[ChallengeCandidate], amount_cents: int
) -> Sequence[ChallengeCandidate]:
    price = _compute_cents(candidates[0].challenge) if candidates else amount_cents
    if price != amount_cents:
        raise PaymentRequiredError(
            "payment_failed",
            f"The gateway asks for {price:f} cents, not the {amount_cents} you're paying",
        )

    return candidates


def _construct_pay(methods: Sequence[ClientMethod]) -> Pay:
    async def pay(request: httpx.Request, amount_cents: int) -> httpx.Response:
        transport = PaymentTransport(
            methods,
            max_payment_retries=1,
            order_challenges=lambda candidates: _check_price(candidates, amount_cents),
        )

        async with httpx.AsyncClient(transport=transport) as client:
            try:
                return await client.send(request)
            except NoMethodFoundError as error:
                if not error.challenges:
                    raise

                raise _construct_unpayable_error(error.challenges) from None

    return pay


def mpp_payments(
    methods: ClientMethod | Sequence[ClientMethod],
    *,
    recurring_token: RecurringToken | None = None,
) -> Payments:
    """Buys AgentJam credits over MPP, which fill the AgentJam Wallet that pays for tasks.

    Each payment asks one of `methods` for a new credential, preferring the gateway's order,
    so a Stripe `create_token` must return a new token every time.

    Args:
        methods: The pympp client methods that pay, such as `charge()` from `mpp.methods.stripe.client` or `mpp.methods.tempo.client`.
        recurring_token: Issues a recurring token that reloads the AgentJam Wallet whenever it runs low.
    Returns:
        The `payments` option for `connect()`.
    """
    payers = [methods] if isinstance(methods, ClientMethod) else list(methods)
    subscriber = (
        None if recurring_token is None else _construct_subscriber(recurring_token)
    )

    return Payments(
        buy=_construct_pay(payers),
        subscribe=None if subscriber is None else _construct_pay([subscriber]),
    )


def stablecoin_payments(*, account: StablecoinWallet) -> Payments:
    """Buys AgentJam credits over MPP in USD stablecoin on Tempo, which buys any amount from 1 cent.

    The wallet must hold enough stablecoin to pay each top-up and its network fee.

    Args:
        account: The wallet that pays for each top-up.
    Returns:
        The `payments` option for `connect()`.
    """
    return mpp_payments(tempo.charge(account=account))


def stripe_payments(
    *,
    payment_method: str,
    api_key: str | None = None,
    create_token: CreateToken | None = None,
    wallet: StablecoinWallet | None = None,
    recurring_token: RecurringToken | None = None,
) -> Payments:
    """Buys AgentJam credits over MPP with a card saved on your own Stripe account.

    It issues a new shared payment token for each top-up with your secret key. Pass `create_token`
    instead of `api_key` to issue the tokens yourself, such as from a server that keeps the key.

    Args:
        payment_method: The payment method saved on your Stripe account that pays, such as `pm_…`.
        api_key: Your Stripe secret or restricted key, which issues a new shared payment token for each top-up.
        create_token: Issues a new shared payment token for each top-up instead of the SDK.
        wallet: A stablecoin wallet that pays instead of the card whenever the gateway takes stablecoin, including for top-ups under $5.
        recurring_token: Issues a recurring token that reloads the AgentJam Wallet whenever it runs low.
    Returns:
        The `payments` option for `connect()`.
    Raises:
        AgentJamError: If `create_token` is left out and `api_key` is empty or isn't a Stripe secret or restricted key.
    """
    if create_token is None:
        create_token = issue_token(api_key=api_key, payment_method=payment_method)

    card = stripe.charge(create_token=create_token, payment_method=payment_method)
    methods = [card] if wallet is None else [tempo.charge(account=wallet), card]

    return mpp_payments(methods, recurring_token=recurring_token)
