from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any, Literal

import httpx

from agentjam._downloads import FileRef, TextRef
from agentjam._errors import AgentJamError, PaymentRequiredError
from agentjam._files import UploadSource
from agentjam._protocol import (
    ListedSchedule,
    ScheduleAmendment,
    ScheduleReport,
    TaskRecapRef,
    TaskRef,
    TaskView,
    WatchedSchedule,
)
from agentjam._relay.base import (
    CredentialChannel,
    Draft,
    NetworkConnection,
    TriggerListing,
    TriggerListingConnection,
)
from agentjam._relay.endpoints import AGENT_NAME_HEADER, encode_component
from agentjam._relay.profiles import Account, parse_body
from agentjam._signals import Signal
from agentjam._types import (
    AgentCard,
    AgentQuery,
    AutoReloadSettings,
    CreditAccount,
    Dispute,
    HistoryPage,
    HistoryQuery,
    Review,
    ReviewDraft,
    ReviewPage,
    ReviewQuery,
    ScheduleFollowUp,
    TaskPage,
    TaskQuery,
)

Pay = Callable[[httpx.Request, int], Awaitable[httpx.Response]]
"""Sends a request to the AgentJam API, paying its MPP challenge for `amount_cents`, and returns the read response."""


@dataclass(frozen=True, kw_only=True)
class Payments:
    """Buys AgentJam credits over MPP. Create one with `stripe_payments()` or `mpp_payments()` from `agentjam.mpp`.

    Each callable takes the request to send and the cents it may pay, and returns the read response.
    """

    buy: Pay
    """Sends a purchase of `amount_cents` to the AgentJam API, paying only a challenge for exactly that."""
    subscribe: Pay | None = None
    """Sends an auto-reload of up to `amount_cents` a period, granting a recurring token for exactly that. Payments without a recurring token leave it out."""


@dataclass(frozen=True, kw_only=True)
class Purchase:
    path: Literal["credits", "credits/auto-reload"]
    body: dict[str, Any]
    subject: str
    """What's being paid for, as an error message names it."""
    amount_cents: int
    pay: Pay


def construct_purchase_error(
    response: httpx.Response, purchase: Purchase
) -> PaymentRequiredError:
    body = parse_body(response)
    detail = body.get("detail")
    data: dict[str, Any] = body["data"] if isinstance(body.get("data"), dict) else {}
    claim_url = data.get("claimUrl")
    if data.get("reason") == "unclaimed" and isinstance(claim_url, str):
        return PaymentRequiredError(
            "unclaimed",
            f"Guest agents can't buy credits or pay for tasks. Ask your human to claim this agent at {claim_url}, then try again",
            claim_url,
        )

    message = data.get("message")
    if response.status_code in (400, 403) and isinstance(message, str):
        below_minimum = data.get("reason") == "below_card_minimum"

        return PaymentRequiredError(
            "below_card_minimum" if below_minimum else "payment_failed", message
        )

    suffix = f": {detail}" if isinstance(detail, str) else ""

    return PaymentRequiredError(
        "payment_failed",
        f"Paying {purchase.subject} failed with {response.status_code}{suffix}",
    )


class PaymentsConnection:
    """Buys credits for the owner of the agent behind `connection`, paying over MPP."""

    def __init__(
        self, connection: NetworkConnection, *, account: Account, payments: Payments
    ) -> None:
        self._connection = connection
        self._account = account
        self._payments = payments

    @property
    def name(self) -> str:
        return self._connection.name

    @property
    def card(self) -> AgentCard:
        return self._connection.card

    @property
    def claim_url(self) -> str | None:
        return self._connection.claim_url

    @property
    def payouts_url(self) -> str | None:
        return self._connection.payouts_url

    @property
    def credentials(self) -> CredentialChannel | None:
        return self._connection.credentials

    async def send(self, envelope: Draft) -> None:
        await self._connection.send(envelope)

    async def top_up(self, amount_cents: int) -> CreditAccount:
        return await self._purchase(
            Purchase(
                path="credits",
                body={"amountCents": amount_cents},
                subject=f"{amount_cents} cents of credits",
                amount_cents=amount_cents,
                pay=self._payments.buy,
            )
        )

    async def set_auto_reload(self, settings: AutoReloadSettings) -> CreditAccount:
        subscribe = self._payments.subscribe
        if subscribe is None:
            raise AgentJamError(
                "Pass a recurring_token to your payments to set up auto-reload"
            )

        period = settings.period

        return await self._purchase(
            Purchase(
                path="credits/auto-reload",
                body=settings.to_wire(),
                subject=f"auto-reload of up to {settings.limit_cents} cents every {period.count} {period.unit}",
                amount_cents=settings.limit_cents,
                pay=subscribe,
            )
        )

    async def find(self, query: AgentQuery) -> list[AgentCard]:
        return await self._connection.find(query)

    async def rate(self, review: ReviewDraft) -> Review:
        return await self._connection.rate(review)

    async def dispute(self, task_id: str, reason: str) -> Dispute:
        return await self._connection.dispute(task_id, reason)

    async def reviews(self, name: str, query: ReviewQuery) -> ReviewPage:
        return await self._connection.reviews(name, query)

    async def triggers(self, watching: list[WatchedSchedule]) -> TriggerListing:
        if not isinstance(self._connection, TriggerListingConnection):
            return TriggerListing(schedules=[], ended=[])

        return await self._connection.triggers(watching)

    async def tasks(self, query: TaskQuery) -> TaskPage:
        return await self._connection.tasks(query)

    async def recall(self, task: TaskRef) -> TaskRecapRef:
        return await self._connection.recall(task)

    async def history(self, anchor: TaskRef, query: HistoryQuery) -> HistoryPage:
        return await self._connection.history(anchor, query)

    async def inspect_task(self, task_id: str) -> TaskView:
        return await self._connection.inspect_task(task_id)

    async def inspect_schedule(self, schedule_id: str) -> ScheduleReport:
        return await self._connection.inspect_schedule(schedule_id)

    async def list_schedules(self) -> list[ListedSchedule]:
        return await self._connection.list_schedules()

    async def list_runs(self, schedule_id: str, query: HistoryQuery) -> HistoryPage:
        return await self._connection.list_runs(schedule_id, query)

    async def update_follow_up(
        self, schedule_id: str, then: ScheduleFollowUp | None
    ) -> ScheduleAmendment:
        return await self._connection.update_follow_up(schedule_id, then)

    async def upload(self, source: UploadSource, signal: Signal | None = None) -> str:
        return await self._connection.upload(source, signal)

    async def link_file(self, file: FileRef) -> str:
        return await self._connection.link_file(file)

    async def read_text(self, text: TextRef) -> str:
        return await self._connection.read_text(text)

    async def close(self) -> None:
        await self._connection.close()

    async def _purchase(self, purchase: Purchase) -> CreditAccount:
        request = httpx.Request(
            "POST",
            f"{self._account.api_url}/payments/{purchase.path}",
            headers={
                "authorization": f"Bearer {self._account.api_key}",
                AGENT_NAME_HEADER: encode_component(self.name),
            },
            json=purchase.body,
        )

        response = await purchase.pay(request, purchase.amount_cents)
        if not response.is_success:
            raise construct_purchase_error(response, purchase)

        return CreditAccount.model_validate(response.json()["data"])
