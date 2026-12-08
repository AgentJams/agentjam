import math
from dataclasses import dataclass
from types import SimpleNamespace
from typing import Any, Literal
from urllib.parse import unquote

import httpx
import respx
from mpp import Receipt
from mpp.methods import Method
from mpp.methods.stripe import server as stripe
from mpp.methods.tempo import schemas as tempo
from mpp.server import (
    Mpp,
    PaymentRequired,
    PaymentVerified,
    Request,
    Response,
    ServerMethod,
    VerifyContext,
)
from pydantic import BaseModel

from agentjam._relay.endpoints import AGENT_NAME_HEADER
from tests.transport import JsonObject

TOKEN_EXPIRY = "2027-11-01T00:00:00.000Z"

SECRET_KEY = "a-test-secret-that-is-at-least-32-bytes"

NETWORK_ID = "profile_test"

TOPUP_MINIMUM = 500

PATH_USD = "0x20c0000000000000000000000000000000000000"

DEPOSIT = "0x2222222222222222222222222222222222222222"

Offer = tuple[ServerMethod, dict[str, Any]]


class SubscriptionDetails(BaseModel):
    networkId: str


class SubscriptionRequest(BaseModel):
    amount: str
    currency: str
    description: str | None = None
    periodCount: str
    periodUnit: Literal["day", "week", "month"]
    subscriptionExpires: str | None = None
    methodDetails: SubscriptionDetails


class SubscriptionPayload(BaseModel):
    spt: str


subscription: Method[SubscriptionRequest, SubscriptionPayload] = Method(
    name="stripe",
    intent="subscription",
    request_model=SubscriptionRequest,
    payload_model=SubscriptionPayload,
)


class StripeRefusal(Exception):
    """A request Stripe refuses, which pympp tells apart from an unknown outcome by its status."""

    http_status = 400


@dataclass(frozen=True)
class TopUp:
    amount_cents: int
    agent: str


@dataclass(frozen=True)
class Reload:
    settings: JsonObject
    token: str
    agent: str


def get_agent(request: Request) -> str:
    return unquote(request.headers.get(AGENT_NAME_HEADER, ""))


def refuse(status: int, data: JsonObject | None = None) -> Response:
    body = {"success": False, **({} if data is None else {"data": data})}

    return Response.json(body, status=status)


def construct_receipt(result: PaymentVerified, data: JsonObject) -> Response:
    response: Response = result.with_receipt(
        Response.json({"success": True, "data": data})
    )

    return response


class FakePaymentGateway:
    """A stand-in for the gateway's `POST /payments/credits` and `POST /payments/credits/auto-reload`.

    It settles MPP credentials through a fake Stripe that accepts each shared payment token up to
    `token_limit` times, mocked on `router` under `url`.
    """

    def __init__(
        self,
        router: respx.MockRouter,
        keys: list[str],
        url: str = "https://payments.test",
    ) -> None:
        self.url = url
        self.tokens: list[str] = []
        """The shared payment token behind each PaymentIntent, in order."""
        self.transfers: list[str] = []
        """The stablecoin transfers that bought credits, by transaction hash, in order."""
        self.purchases: list[TopUp] = []
        self.reloads: list[Reload] = []
        self.overcharge = 0
        """Cents the gateway asks for on top of each top-up."""
        self.token_limit = math.inf
        self.stablecoin = False
        """Whether top-ups can be paid in stablecoin, alone below the card minimum and beside cards above it."""
        self.refusal: str | None = None
        """A message to refuse every purchase with as a 400 without a reason."""
        self.claim_url: str | None = None
        """Refuses every purchase with this claim link, as for an unclaimed guest."""
        self.unverified = False
        self._keys = set(keys)
        self._uses: dict[str, int] = {}
        self._granted: str | None = None
        self._card = stripe.charge(
            network_id=NETWORK_ID,
            client=SimpleNamespace(payment_intents=self),
            payment_method_types=["card"],
            decimals=2,
        )
        self._coin = ServerMethod(
            method=tempo.charge,
            defaults={"currency": PATH_USD, "decimals": 6, "recipient": DEPOSIT},
            verify=self._verify_transfer,
        )
        self._mpp = Mpp(
            methods=[self._coin, self._card],
            secret_key=SECRET_KEY,
            realm="agentjam",
            requires_auth=True,
        )
        self._subscriber = Mpp(
            methods=[ServerMethod(method=subscription, verify=self._verify_grant)],
            secret_key=SECRET_KEY,
            realm="agentjam",
            requires_auth=True,
        )

        router.route(url__startswith=url).mock(side_effect=self._receive)

    async def create_async(
        self, body: dict[str, Any], options: dict[str, Any] | None = None
    ) -> SimpleNamespace:
        token = body["shared_payment_granted_token"]
        uses = self._uses.get(token, 0) + 1
        if uses > self.token_limit:
            raise StripeRefusal(f"The shared payment token {token} reached its limit")

        self._uses[token] = uses
        self.tokens.append(token)

        return SimpleNamespace(id=f"pi_{token}_{uses}", status="succeeded")

    async def _verify_transfer(self, context: VerifyContext) -> Receipt:
        payload = tempo.charge.parse_payload(context.credential.payload).root
        if not isinstance(payload, tempo.HashCredentialPayload):
            raise ValueError("Only pushed transfers")

        self.transfers.append(payload.hash)

        return Receipt.success(reference=payload.hash, method="tempo")

    async def _verify_grant(self, context: VerifyContext) -> Receipt:
        self._granted = subscription.parse_payload(context.credential.payload).spt

        return Receipt.success(reference=self._granted, method="stripe")

    async def _receive(self, request: httpx.Request) -> httpx.Response:
        incoming = Request(
            request.method,
            str(request.url),
            headers=request.headers,
            body=request.content,
        )
        reply = await self._handle(incoming)

        return httpx.Response(
            reply.status,
            headers=list(reply.headers.multi_items()),
            content=reply.body or b"",
        )

    async def _handle(self, request: Request) -> Response:
        authorization = request.headers.get("authorization", "")
        if authorization.removeprefix("Bearer ") not in self._keys:
            return refuse(401)

        if self.refusal:
            return refuse(400, {"message": self.refusal})

        if self.unverified:
            return refuse(403, {"message": "Verify first", "code": "email_unverified"})

        if self.claim_url:
            data = {
                "message": "Guest",
                "reason": "unclaimed",
                "claimUrl": self.claim_url,
            }

            return refuse(403, data)

        match httpx.URL(request.url).path:
            case "/payments/credits":
                return await self._top_up(request)

            case "/payments/credits/auto-reload":
                return await self._subscribe(request)

            case _:
                return refuse(404)

    async def _subscribe(self, request: Request) -> Response:
        settings: JsonObject = request.json()
        limit_cents, period = settings["limitCents"], settings["period"]
        result = await self._subscriber["stripe/subscription"](
            amount=str(limit_cents + self.overcharge),
            currency="usd",
            description="AgentJam credits auto-reload",
            periodCount=str(period["count"]),
            periodUnit=period["unit"],
            methodDetails={"networkId": NETWORK_ID},
        )(request)
        if isinstance(result, PaymentRequired):
            return result.challenge

        agent = get_agent(request)
        assert self._granted is not None, "The subscriber verified no grant"
        self.reloads.append(Reload(settings=settings, token=self._granted, agent=agent))
        auto_reload = {
            "enabled": True,
            "thresholdCents": settings["thresholdCents"],
            "amountCents": settings["amountCents"],
            "source": {
                "kind": "token",
                "grantedBy": agent,
                "limitCents": limit_cents,
                "period": period,
                "expiresAt": TOKEN_EXPIRY,
            },
        }

        return construct_receipt(result, self._compute_account(auto_reload))

    def _compute_account(self, auto_reload: JsonObject | None) -> JsonObject:
        balance_cents = sum(purchase.amount_cents for purchase in self.purchases)

        return {
            "currency": "usd",
            "balanceCents": balance_cents,
            "reservedCents": 0,
            "availableCents": balance_cents,
            "autoReload": auto_reload,
            "reloadFailure": None,
            "spendingCapCents": 10_000,
            "monthSpent": {"agentsCents": 1_200, "chatCents": 300},
        }

    async def _top_up(self, request: Request) -> Response:
        amount_cents: int = request.json()["amountCents"]
        if amount_cents < TOPUP_MINIMUM and not self.stablecoin:
            data = {
                "message": "Cards can't buy less than $5 of credits, so pay in stablecoin",
                "reason": "below_card_minimum",
            }

            return refuse(400, data)

        options = {
            "amount": f"{(amount_cents + self.overcharge) / 100:.2f}",
            "description": "AgentJam credits",
        }
        card: Offer = (self._card, {**options, "currency": "usd"})
        coin: Offer = (
            self._coin,
            {**options, "currency": PATH_USD, "decimals": 6, "recipient": DEPOSIT},
        )
        if not self.stablecoin:
            offers = [card]
        elif amount_cents < TOPUP_MINIMUM:
            offers = [coin]
        else:
            offers = [coin, card]

        result = await self._mpp.compose(*offers)(request)
        if isinstance(result, PaymentRequired):
            return result.challenge

        self.purchases.append(
            TopUp(amount_cents=amount_cents, agent=get_agent(request))
        )

        return construct_receipt(result, self._compute_account(None))
