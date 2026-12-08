import hashlib
import hmac
import json
import re
import time
from collections.abc import Callable
from datetime import datetime
from typing import Any, Literal
from urllib.parse import urlencode

import httpx

from agentjam._errors import AgentJamError
from agentjam._events import (
    EventSource,
    ReportedEvent,
    SourceDelivery,
    SourceEvent,
    SourceRequest,
    SourceResponse,
    read_source_request,
)
from agentjam._managed_webhooks import (
    ManagedWebhooks,
    Reconcile,
    ScheduleWebhook,
    WebhookStep,
    WebhookSubscriber,
    compute_webhook_secret,
    construct_managed_trigger,
    construct_webhook_key,
    is_matching_secret,
    request_provider,
)
from agentjam._models import WireModel
from agentjam._polling import ErrorHandler, log_error, parse_time, truncate_summary
from agentjam._types import (
    ConnectionFetch,
    JsonObject,
    SecretConnection,
    Trigger,
    TriggerContext,
    TriggerEvent,
    TriggerSchedule,
)
from agentjam._watermarks import MemoryWatermarkStore, WatermarkStore

CONTACT_POINTS_PATH = "/api/v1/provisioning/contact-points"

POLICIES_PATH = "/api/v1/provisioning/policies"

SIGNATURE_HEADER = "x-grafana-alerting-signature"

TIMESTAMP_HEADER = "x-grafana-alerting-timestamp"

MAX_WEBHOOK_AGE_SECONDS = 300

MATCHER_PATTERN = re.compile(
    r'([A-Za-z_]\w*)\s*(=~|!~|!=|=)\s*(?:"((?:[^"\\]|\\.)*)"|([^,"]*))'
)

GrafanaStatus = Literal["firing", "resolved"]

GrafanaMatcher = list[str]


class GrafanaAlertData(WireModel):
    """An alert that started or stopped firing, as the `task.event.data` of an `alert` run."""

    status: GrafanaStatus
    title: str
    """The alert's `alertname` label."""
    labels: dict[str, str]
    """The alert's labels, leaving out Grafana's own, which start with `__`."""
    annotations: dict[str, str]
    fingerprint: str
    starts_at: str
    ends_at: str
    url: str | None = None
    """The alert rule's page in Grafana."""


def parse_matchers(matchers: str | None) -> list[GrafanaMatcher]:
    text = matchers or ""
    if re.sub(r"[\s,]", "", MATCHER_PATTERN.sub("", text)):
        raise AgentJamError(
            f'Grafana matchers must be label matchers like service="checkout", not {text}'
        )

    return [
        [
            label,
            operator,
            bare.strip() if quoted is None else re.sub(r"\\(.)", r"\1", quoted),
        ]
        for label, operator, quoted, bare in (
            (match[1], match[2], match[3], match[4] or "")
            for match in MATCHER_PATTERN.finditer(text)
        )
    ]


async def request_grafana(
    fetch: ConnectionFetch,
    path: str,
    *,
    method: str = "GET",
    body: JsonObject | None = None,
) -> Any:
    return await request_provider(
        fetch,
        "Grafana",
        path,
        method=method,
        headers={"x-disable-provenance": "true"},
        body=body,
    )


async def find_contact_point(fetch: ConnectionFetch, name: str) -> JsonObject | None:
    found = await request_grafana(
        fetch, f"{CONTACT_POINTS_PATH}?{urlencode({'name': name})}"
    )

    return found[0] if found else None


# WARNING: Grafana keeps every notification policy in one tree, so schedules updating it at once can drop a route.
async def update_policies(
    fetch: ConnectionFetch,
    update: Callable[[list[JsonObject]], list[JsonObject]],
) -> None:
    root = await request_grafana(fetch, POLICIES_PATH) or {}
    routes = root.pop("routes", [])

    await request_grafana(
        fetch, POLICIES_PATH, method="PUT", body={**root, "routes": update(routes)}
    )


def subscribe_alerts(connection: SecretConnection) -> WebhookStep:
    async def subscribe(
        webhook: ScheduleWebhook, schedule: TriggerSchedule, context: TriggerContext
    ) -> None:
        matchers = parse_matchers(schedule.config.get("matchers"))
        fetch = context.connection_fetch(connection)
        existing = await find_contact_point(fetch, webhook.name)
        uid = existing["uid"] if existing else webhook.name

        await request_grafana(
            fetch,
            f"{CONTACT_POINTS_PATH}/{uid}" if existing else CONTACT_POINTS_PATH,
            method="PUT" if existing else "POST",
            body={
                "uid": uid,
                "name": webhook.name,
                "type": "webhook",
                "settings": {
                    "url": webhook.url,
                    "httpMethod": "POST",
                    "hmacConfig": {
                        "secret": webhook.secret,
                        "header": SIGNATURE_HEADER,
                        "timestampHeader": TIMESTAMP_HEADER,
                    },
                },
                "disableResolveMessage": False,
            },
        )
        await update_policies(
            fetch,
            lambda routes: [
                {
                    "receiver": webhook.name,
                    "object_matchers": matchers,
                    "continue": True,
                },
                *(route for route in routes if route.get("receiver") != webhook.name),
            ],
        )

    return subscribe


def unsubscribe_alerts(connection: SecretConnection) -> WebhookStep:
    async def unsubscribe(
        webhook: ScheduleWebhook, _: TriggerSchedule, context: TriggerContext
    ) -> None:
        fetch = context.connection_fetch(connection)
        await update_policies(
            fetch,
            lambda routes: [
                route for route in routes if route.get("receiver") != webhook.name
            ],
        )

        existing = await find_contact_point(fetch, webhook.name)
        if existing:
            await request_grafana(
                fetch, f"{CONTACT_POINTS_PATH}/{existing['uid']}", method="DELETE"
            )

    return unsubscribe


def construct_alert_event(alert: JsonObject, status: GrafanaStatus) -> TriggerEvent:
    labels: dict[str, str] = alert["labels"]
    fingerprint: str = alert["fingerprint"]
    title = labels.get("alertname", fingerprint)
    data = GrafanaAlertData(
        status=status,
        title=title,
        labels={
            label: value
            for label, value in labels.items()
            if not label.startswith("__")
        },
        annotations=alert["annotations"],
        fingerprint=fingerprint,
        starts_at=alert["startsAt"],
        ends_at=alert["endsAt"],
        url=alert.get("generatorURL") or None,
    )

    started_at = int(parse_time(alert["startsAt"]).timestamp() * 1000)

    return TriggerEvent(
        id=f"grafana:{fingerprint}:{started_at}:{status}",
        summary=truncate_summary(f"Grafana alert {status}: {title}"),
        data=data.to_wire(),
    )


def reconcile_alerts(connection: SecretConnection) -> Reconcile:
    async def reconcile(
        since: datetime, schedule: TriggerSchedule, context: TriggerContext
    ) -> list[TriggerEvent]:
        matchers = parse_matchers(schedule.config.get("matchers"))
        query = urlencode(
            [
                ("active", "true"),
                ("silenced", "false"),
                ("inhibited", "false"),
                *(
                    ("filter", f"{label}{operator}{json.dumps(value)}")
                    for label, operator, value in matchers
                ),
            ]
        )
        alerts = await request_grafana(
            context.connection_fetch(connection),
            f"/api/alertmanager/grafana/api/v2/alerts?{query}",
        )
        fresh = sorted(
            (alert for alert in alerts or [] if parse_time(alert["startsAt"]) >= since),
            key=lambda alert: parse_time(alert["startsAt"]),
        )

        return [construct_alert_event(alert, "firing") for alert in fresh]

    return reconcile


def read_receiver(body: str) -> str:
    try:
        receiver = json.loads(body).get("receiver")
    except (ValueError, AttributeError):
        return ""

    return receiver if isinstance(receiver, str) else ""


def is_signed(secret: str, headers: httpx.Headers, body: str) -> bool:
    timestamp = headers.get(TIMESTAMP_HEADER, "")
    try:
        age_seconds = abs(time.time() - float(timestamp))
    except ValueError:
        return False

    if age_seconds > MAX_WEBHOOK_AGE_SECONDS:
        return False

    webhook_secret = compute_webhook_secret(secret, read_receiver(body))
    expected = hmac.new(
        webhook_secret.encode(), f"{timestamp}:{body}".encode(), hashlib.sha256
    ).hexdigest()

    return is_matching_secret(headers.get(SIGNATURE_HEADER), expected)


class GrafanaWebhooks:
    """Reads the webhooks `grafana_triggers()` creates, verifying each one's signature."""

    def __init__(self, secret: str) -> None:
        self._secret = secret

    async def receive(self, request: SourceRequest | httpx.Request) -> SourceDelivery:
        """Verifies a Grafana webhook and reads the alerts it carries.

        Args:
            request: Grafana's webhook request.

        Returns:
            The answer to send Grafana, and the events to dispatch.
        """
        received = await read_source_request(request)
        if not is_signed(self._secret, received.headers, received.body):
            return SourceDelivery(
                response=SourceResponse(status=401, body="Invalid Grafana signature")
            )

        payload = json.loads(received.body)
        event_keys = [construct_webhook_key("grafana", payload["receiver"])]
        events: list[SourceEvent] = [
            ReportedEvent(
                event_keys=event_keys,
                event=construct_alert_event(alert, alert["status"]),
            )
            for alert in payload["alerts"]
        ]

        return SourceDelivery(response=SourceResponse(status=200), events=events)


def grafana_webhooks(*, secret: str) -> EventSource:
    """Reads the webhooks `grafana_triggers()` creates, for `agent.receive_events()` at the URL you passed it.

    It checks each request's signature with its schedule's secret in constant time, and responds to one that isn't
    signed in the last five minutes with a `401`.

    Args:
        secret: The secret you passed to `grafana_triggers()`.

    Returns:
        An event source for Grafana's webhooks.
    """
    return GrafanaWebhooks(secret)


def grafana_triggers(
    connection: SecretConnection,
    *,
    url: str,
    secret: str,
    watermarks: WatermarkStore | None = None,
    poll_interval_minutes: float = 5,
    on_error: ErrorHandler = log_error,
) -> dict[str, Trigger]:
    """Triggers that run a schedule when a Grafana instance's alerts fire or resolve, for a skill whose connections include `connection`.

    The connection's service account token must be allowed to write notification settings, such as an Editor's. Each
    schedule gets its own webhook contact point and a notification policy that copies it the alerts it watches before
    the rest of the policy tree routes them as before, plus a poll of firing alerts for any webhook it loses. Both are
    removed once the schedule ends.

    Args:
        connection: The skill's Grafana connection.
        url: The public URL where your server passes Grafana's webhooks to `agent.receive_events()`.
        secret: A secret only your agent knows, which each schedule's webhook secret derives from.
        watermarks: Where the fallback polls keep each schedule's progress. Defaults to a `MemoryWatermarkStore`.
        poll_interval_minutes: How often the fallback polls look for alerts a webhook missed.
        on_error: Handles a failed fallback poll, which is tried again at the next interval. Defaults to logging it.

    Returns:
        The `alert` trigger, for a skill's `triggers`.
    """
    webhooks = ManagedWebhooks(
        url=url,
        secret=secret,
        watermarks=watermarks if watermarks is not None else MemoryWatermarkStore(),
        poll_interval_minutes=poll_interval_minutes,
        on_error=on_error,
    )
    subscriber = WebhookSubscriber(
        provider="grafana",
        description="A Grafana alert starts or stops firing",
        config={
            "type": "object",
            "properties": {
                "matchers": {
                    "type": "string",
                    "description": 'Label matchers narrowing the alerts to watch, such as service="checkout",env=~"prod|staging". Every alert is watched when left out',
                }
            },
        },
        subscribe=subscribe_alerts(connection),
        unsubscribe=unsubscribe_alerts(connection),
        reconcile=reconcile_alerts(connection),
    )

    return {"alert": construct_managed_trigger(subscriber, webhooks, GrafanaAlertData)}
