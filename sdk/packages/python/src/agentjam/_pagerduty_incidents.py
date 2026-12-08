from collections.abc import Mapping
from typing import Any, Literal, TypeGuard, get_args
from urllib.parse import urlencode

import httpx

from agentjam._connections import CredentialSource
from agentjam._events import EventSource
from agentjam._managed_webhooks import (
    SECRET_HEADER,
    SUBSCRIPTION_HEADER,
    HeaderWebhooks,
    ManagedWebhooks,
    ScheduleWebhook,
    WebhookStep,
    WebhookSubscriber,
    construct_managed_trigger,
    request_provider,
)
from agentjam._models import WireModel
from agentjam._polling import truncate_summary
from agentjam._types import (
    JsonObject,
    Trigger,
    TriggerContext,
    TriggerEvent,
    TriggerSchedule,
)

PAGERDUTY_API = "https://api.pagerduty.com"

SUBSCRIPTIONS_PAGE_SIZE = 100

REFERENCE_PATTERN = "^[A-Z0-9]{1,32}$"

PagerDutyIncidentEvent = Literal[
    "incident.acknowledged",
    "incident.annotated",
    "incident.delegated",
    "incident.escalated",
    "incident.priority_updated",
    "incident.reassigned",
    "incident.reopened",
    "incident.resolved",
    "incident.responder.added",
    "incident.responder.replied",
    "incident.status_update_published",
    "incident.triggered",
    "incident.unacknowledged",
]
"""An incident event a PagerDuty webhook subscription sends."""

PAGERDUTY_INCIDENT_EVENTS: tuple[PagerDutyIncidentEvent, ...] = get_args(
    PagerDutyIncidentEvent
)
"""The incident events a PagerDuty webhook subscription can send."""


class PagerDutyIncidentData(WireModel):
    """An incident's change, as the `task.event.data` of an `incident` run."""

    event_type: PagerDutyIncidentEvent
    occurred_at: str
    agent: str | None
    """Who made the change, such as a user's name, if anyone did."""
    incident: JsonObject
    """The incident as PagerDuty describes it, with its `id`, `title`, `status`, `urgency`, `service` and `html_url`."""


async def fetch_pagerduty(
    url: str,
    *,
    method: str = "GET",
    headers: Mapping[str, str] | None = None,
    content: bytes | str | None = None,
    json: Any = None,
) -> httpx.Response:
    async with httpx.AsyncClient(base_url=PAGERDUTY_API) as client:
        return await client.request(
            method, url, headers=headers, content=content, json=json
        )


async def request_pagerduty(
    token: str, path: str, *, method: str = "GET", body: JsonObject | None = None
) -> Any:
    return await request_provider(
        fetch_pagerduty,
        "PagerDuty",
        path,
        method=method,
        headers={
            "accept": "application/vnd.pagerduty+json;version=2",
            "authorization": f"Bearer {token}",
        },
        body=body,
    )


async def find_subscription(token: str, name: str) -> JsonObject | None:
    offset = 0
    while True:
        query = urlencode({"limit": SUBSCRIPTIONS_PAGE_SIZE, "offset": offset})
        page = await request_pagerduty(token, f"/webhook_subscriptions?{query}") or {}
        found = next(
            (
                subscription
                for subscription in page.get("webhook_subscriptions", [])
                if subscription.get("description") == name
            ),
            None,
        )
        if found or not page.get("more"):
            return found

        offset += SUBSCRIPTIONS_PAGE_SIZE


async def delete_subscription(token: str, name: str) -> None:
    existing = await find_subscription(token, name)
    if existing:
        await request_pagerduty(
            token, f"/webhook_subscriptions/{existing['id']}", method="DELETE"
        )


def construct_filter(config: dict[str, Any]) -> JsonObject:
    if "service" in config:
        return {"type": "service_reference", "id": config["service"]}
    if "team" in config:
        return {"type": "team_reference", "id": config["team"]}

    return {"type": "account_reference"}


def subscribe_incidents(connection: CredentialSource) -> WebhookStep:
    async def subscribe(
        webhook: ScheduleWebhook, schedule: TriggerSchedule, context: TriggerContext
    ) -> None:
        token = await context.credentials(connection)

        # WARNING: PagerDuty can't change a subscription's headers, so a changed URL or secret needs a new subscription.
        await delete_subscription(token, webhook.name)
        await request_pagerduty(
            token,
            "/webhook_subscriptions",
            method="POST",
            body={
                "webhook_subscription": {
                    "type": "webhook_subscription",
                    "description": webhook.name,
                    "events": schedule.config.get(
                        "events", list(PAGERDUTY_INCIDENT_EVENTS)
                    ),
                    "filter": construct_filter(schedule.config),
                    "delivery_method": {
                        "type": "http_delivery_method",
                        "url": webhook.url,
                        "custom_headers": [
                            {"name": SUBSCRIPTION_HEADER, "value": webhook.name},
                            {"name": SECRET_HEADER, "value": webhook.secret},
                        ],
                    },
                }
            },
        )

    return subscribe


def unsubscribe_incidents(connection: CredentialSource) -> WebhookStep:
    async def unsubscribe(
        webhook: ScheduleWebhook, _: TriggerSchedule, context: TriggerContext
    ) -> None:
        await delete_subscription(await context.credentials(connection), webhook.name)

    return unsubscribe


def is_incident_event(event_type: object) -> TypeGuard[PagerDutyIncidentEvent]:
    return event_type in PAGERDUTY_INCIDENT_EVENTS


def read_pagerduty_webhook(payload: JsonObject) -> list[TriggerEvent]:
    event = payload.get("event") or {}
    event_type = event.get("event_type")
    if not event.get("id") or not is_incident_event(event_type):
        return []

    agent = (event.get("agent") or {}).get("summary")
    incident = event.get("data") or {}
    change = event_type.removeprefix("incident.").replace(".", " ").replace("_", " ")
    data = PagerDutyIncidentData(
        event_type=event_type,
        occurred_at=event.get("occurred_at", ""),
        agent=agent,
        incident=incident,
    )
    by = f" by {agent}" if agent else ""

    return [
        TriggerEvent(
            id=f"pagerduty:{event['id']}",
            summary=truncate_summary(
                f"PagerDuty incident {change}{by}: {incident.get('title', '')}"
            ),
            data=data.model_dump(mode="json"),
        )
    ]


def pagerduty_webhooks(*, secret: str) -> EventSource:
    """Reads the webhooks `pagerduty_triggers()` subscribes to, for `agent.receive_events()` at the URL you passed it.

    It checks each request carries its schedule's secret in constant time, and responds to one that doesn't with a
    `401`.

    Args:
        secret: The secret you passed to `pagerduty_triggers()`.

    Returns:
        An event source for PagerDuty's webhooks.
    """
    return HeaderWebhooks("pagerduty", secret, read_pagerduty_webhook)


def pagerduty_triggers(
    connection: CredentialSource, *, url: str, secret: str
) -> dict[str, Trigger]:
    """Triggers that run a schedule on a PagerDuty account's incidents, for a skill whose connections include `connection`.

    The connection needs the `webhook_subscriptions.read` and `webhook_subscriptions.write` scopes. Each schedule gets
    its own webhook subscription, which PagerDuty sends to `url` for `pagerduty_webhooks()` to read, and which is
    removed once the schedule ends.

    Args:
        connection: The skill's PagerDuty connection.
        url: The public URL where your server passes PagerDuty's webhooks to `agent.receive_events()`.
        secret: A secret only your agent knows, which each schedule's webhook secret derives from.

    Returns:
        The `incident` trigger, for a skill's `triggers`.
    """
    subscriber = WebhookSubscriber(
        provider="pagerduty",
        description="A PagerDuty incident is triggered, acknowledged, resolved or otherwise changes",
        config={
            "type": "object",
            "properties": {
                "events": {
                    "type": "array",
                    "items": {"enum": list(PAGERDUTY_INCIDENT_EVENTS)},
                    "minItems": 1,
                    "uniqueItems": True,
                    "description": "The incident events to run on, such as incident.triggered. Defaults to all of them",
                },
                "service": {
                    "type": "string",
                    "pattern": REFERENCE_PATTERN,
                    "description": "The id of the service whose incidents to watch",
                },
                "team": {
                    "type": "string",
                    "pattern": REFERENCE_PATTERN,
                    "description": "The id of the team whose incidents to watch",
                },
            },
            "not": {"required": ["service", "team"]},
        },
        subscribe=subscribe_incidents(connection),
        unsubscribe=unsubscribe_incidents(connection),
    )

    return {
        "incident": construct_managed_trigger(
            subscriber, ManagedWebhooks(url=url, secret=secret), PagerDutyIncidentData
        )
    }
