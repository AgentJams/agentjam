import asyncio
import hashlib
import hmac
import json
from collections.abc import Awaitable, Callable, Mapping
from contextlib import suppress
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from email.utils import parsedate_to_datetime
from typing import Any, TypeAlias

import httpx

from agentjam._backoff import BackoffTiming, compute_backoff
from agentjam._errors import AgentJamError
from agentjam._events import (
    ReportedEvent,
    SourceDelivery,
    SourceEvent,
    SourceRequest,
    SourceResponse,
    read_source_request,
)
from agentjam._models import WireModel
from agentjam._polling import (
    ErrorHandler,
    Watermark,
    compute_now,
    log_error,
    parse_time,
    poll_schedule,
)
from agentjam._types import (
    ConnectionFetch,
    JsonObject,
    JsonSchema,
    StopReason,
    Trigger,
    TriggerActivation,
    TriggerContext,
    TriggerEvent,
    TriggerSchedule,
)
from agentjam._watermarks import MemoryWatermarkStore, WatermarkStore

SUBSCRIPTION_HEADER = "x-agentjam-subscription"
"""The header that names the schedule webhook a request was sent to."""

SECRET_HEADER = "x-agentjam-secret"
"""The header that carries a schedule webhook's secret."""

NAME_PREFIX = "agentjam-"

OVERLAP = timedelta(minutes=2)

RETRIED_STATUSES = frozenset({429, 502, 503, 504})

UNHANDLED_STATUSES = frozenset({429, 503})

IDEMPOTENT_METHODS = frozenset({"GET", "PUT", "DELETE"})

RETRY_TIMING = BackoffTiming(delay=1, max_delay=16)

RETRY_BUDGET_SECONDS = 90


@dataclass(frozen=True, kw_only=True)
class ManagedWebhooks:
    """Where a provider sends each schedule's webhooks, the secret theirs derive from, and how fallback polls run."""

    url: str
    secret: str
    watermarks: WatermarkStore = field(default_factory=MemoryWatermarkStore)
    poll_interval_minutes: float = 5
    on_error: ErrorHandler = log_error


@dataclass(frozen=True, kw_only=True)
class ScheduleWebhook:
    """A schedule's own webhook at a provider, the same each time its trigger activates."""

    name: str
    """Names what the trigger creates at the provider, such as `agentjam-1f2e3d4c5b6a7980`."""
    url: str
    secret: str
    """The schedule's own secret, which the provider sends or signs each request with."""


WebhookStep: TypeAlias = Callable[
    [ScheduleWebhook, TriggerSchedule, TriggerContext], Awaitable[None]
]

Reconcile: TypeAlias = Callable[
    [datetime, TriggerSchedule, TriggerContext], Awaitable[list[TriggerEvent]]
]


@dataclass(frozen=True, kw_only=True)
class WebhookSubscriber:
    """What a managed webhook trigger does at its provider for each schedule."""

    provider: str
    description: str
    config: JsonSchema
    subscribe: WebhookStep
    """Creates or updates the schedule's webhook at the provider. It must be safe to repeat."""
    unsubscribe: WebhookStep
    """Removes what `subscribe` created, leaving the rest of the provider's settings as they were."""
    reconcile: Reconcile | None = None
    """Lists the events since a time that a lost webhook would miss, with the same ids their webhooks carry."""


def compute_webhook_secret(secret: str, name: str) -> str:
    """Derives the secret of the schedule webhook named `name` from your agent's `secret`."""
    return hmac.new(secret.encode(), name.encode(), hashlib.sha256).hexdigest()


def is_matching_secret(received: str | None, expected: str) -> bool:
    """Checks in constant time whether a request's `received` secret or signature is the `expected` one."""
    return received is not None and hmac.compare_digest(
        received.encode(), expected.encode()
    )


def construct_webhook_key(provider: str, name: str) -> str:
    """The key a schedule webhook's events are dispatched under."""
    return f"{provider}:{name}"


def is_retryable(method: str, status: int) -> bool:
    """Whether a request answered `status` is worth sending again and safe to, since it went unhandled or is idempotent."""
    return status in UNHANDLED_STATUSES or (
        method in IDEMPOTENT_METHODS and status in RETRIED_STATUSES
    )


def compute_retry_after(headers: httpx.Headers) -> float:
    """Returns the seconds a `Retry-After` in seconds or as an HTTP date asks to wait, or 0 if there's none."""
    value = headers.get("retry-after", "")

    if value.isdecimal():
        return float(value)

    with suppress(TypeError, ValueError):
        return (parsedate_to_datetime(value) - datetime.now(UTC)).total_seconds()

    return 0


def compute_retry_delay(headers: httpx.Headers, attempt: int) -> float:
    return max(compute_retry_after(headers), compute_backoff(attempt, RETRY_TIMING))


async def send_with_retries(
    send: Callable[[], Awaitable[httpx.Response]], method: str
) -> httpx.Response:
    """Sends a request again while its answer `is_retryable`, waiting longer each time, until the retry budget runs out."""
    loop = asyncio.get_running_loop()
    deadline = loop.time() + RETRY_BUDGET_SECONDS
    attempt = 0
    while True:
        response = await send()
        remaining = deadline - loop.time()
        if not is_retryable(method, response.status_code) or remaining <= 0:
            return response

        delay = compute_retry_delay(response.headers, attempt)
        await asyncio.sleep(min(delay, remaining))
        attempt += 1


async def request_provider(
    fetch: ConnectionFetch,
    provider: str,
    path: str,
    *,
    method: str = "GET",
    headers: Mapping[str, str] | None = None,
    body: JsonObject | None = None,
) -> Any:
    """Sends a JSON request to `provider` through `fetch`.

    While the provider is unavailable or rate limits it, it retries with backoff for up to 90 seconds, as long as
    sending the request again is safe.

    Returns:
        The response's body, or None if it's empty or what it names doesn't exist.

    Raises:
        AgentJamError: If the provider answers with another error status, or keeps refusing past the retries.
    """

    async def send() -> httpx.Response:
        return await fetch(
            path,
            method=method,
            headers={
                "accept": "application/json",
                "content-type": "application/json",
                **(headers or {}),
            },
            json=body,
        )

    response = await send_with_retries(send, method)
    if response.status_code == 404:
        return None

    if not response.is_success:
        raise AgentJamError(
            f"{provider} answered {response.status_code} for {path}: {response.text}"
        )

    return response.json() if response.text else None


def construct_schedule_webhook(
    schedule: TriggerSchedule, webhooks: ManagedWebhooks
) -> ScheduleWebhook:
    name = f"{NAME_PREFIX}{hashlib.sha256(schedule.id.encode()).hexdigest()[:16]}"

    return ScheduleWebhook(
        name=name,
        url=webhooks.url,
        secret=compute_webhook_secret(webhooks.secret, name),
    )


async def reconcile_schedule(
    reconcile: Reconcile,
    schedule: TriggerSchedule,
    context: TriggerContext,
    webhooks: ManagedWebhooks,
) -> Callable[[StopReason], None]:
    async def poll(watermark: Watermark) -> None:
        started_at = compute_now()
        since = parse_time(watermark.current["since"])
        checked_at = parse_time(watermark.current["checkedAt"])

        for event in await reconcile(
            max(since, checked_at - OVERLAP), schedule, context
        ):
            await context.fire(event)

        await watermark.advance(checkedAt=started_at)

    now = compute_now()

    return await poll_schedule(
        schedule=schedule,
        watermarks=webhooks.watermarks,
        initial={"since": now, "checkedAt": now},
        interval_minutes=webhooks.poll_interval_minutes,
        target=f"the {schedule.trigger} events of schedule {schedule.id}",
        on_error=webhooks.on_error,
        poll=poll,
    )


def construct_managed_trigger(
    subscriber: WebhookSubscriber, webhooks: ManagedWebhooks, event: type[WireModel]
) -> Trigger:
    """Builds a trigger that gives each schedule its own webhook at the provider while it's active.

    It polls for events a lost webhook would miss when the provider can list them, and removes the webhook once the
    schedule ends.
    """

    async def activate(
        schedule: TriggerSchedule, context: TriggerContext
    ) -> TriggerActivation:
        webhook = construct_schedule_webhook(schedule, webhooks)
        await subscriber.subscribe(webhook, schedule, context)
        stop_polling = (
            None
            if subscriber.reconcile is None
            else await reconcile_schedule(
                subscriber.reconcile, schedule, context, webhooks
            )
        )

        async def stop(reason: StopReason) -> None:
            if stop_polling is not None:
                stop_polling(reason)
            if reason == "ended":
                await subscriber.unsubscribe(webhook, schedule, context)

        return TriggerActivation(
            event_keys=[construct_webhook_key(subscriber.provider, webhook.name)],
            stop=stop,
        )

    return Trigger(
        description=subscriber.description,
        config=subscriber.config,
        event=event,
        on_schedule_active=activate,
    )


class HeaderWebhooks:
    """Reads the webhooks of a provider that sends each schedule webhook's name and secret as headers."""

    def __init__(
        self,
        provider: str,
        secret: str,
        read: Callable[[JsonObject], list[TriggerEvent]],
    ) -> None:
        self._provider = provider
        self._secret = secret
        self._read = read

    async def receive(self, request: SourceRequest | httpx.Request) -> SourceDelivery:
        """Verifies a webhook carries its schedule's secret and reads the events it carries.

        Args:
            request: The provider's webhook request.

        Returns:
            The answer to send the provider, and the events to dispatch.
        """
        received = await read_source_request(request)
        name = received.headers.get(SUBSCRIPTION_HEADER, "")
        expected = compute_webhook_secret(self._secret, name)
        if not is_matching_secret(received.headers.get(SECRET_HEADER), expected):
            return SourceDelivery(
                response=SourceResponse(status=401, body="Invalid webhook secret")
            )

        event_keys = [construct_webhook_key(self._provider, name)]
        events: list[SourceEvent] = [
            ReportedEvent(event_keys=event_keys, event=event)
            for event in self._read(json.loads(received.body))
        ]

        return SourceDelivery(response=SourceResponse(status=200), events=events)
