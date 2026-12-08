import json
from datetime import UTC, datetime
from typing import Any, Literal
from urllib.parse import urlencode

from agentjam._events import EventSource
from agentjam._managed_webhooks import (
    SECRET_HEADER,
    SUBSCRIPTION_HEADER,
    HeaderWebhooks,
    ManagedWebhooks,
    Reconcile,
    ScheduleWebhook,
    WebhookStep,
    WebhookSubscriber,
    construct_managed_trigger,
    request_provider,
)
from agentjam._models import WireModel
from agentjam._polling import ErrorHandler, log_error, truncate_summary
from agentjam._types import (
    ConnectionFetch,
    JsonObject,
    SecretConnection,
    Trigger,
    TriggerContext,
    TriggerEvent,
    TriggerSchedule,
)
from agentjam._utils import format_time
from agentjam._watermarks import MemoryWatermarkStore, WatermarkStore

WEBHOOKS_PATH = "/api/v1/integration/webhooks/configuration/webhooks"

VARIABLES_PATH = "/api/v1/integration/webhooks/configuration/custom-variables"

RULES_PATH = "/api/v2/monitor/notification_rule"

MAX_EVENT_PAGES = 10

MAX_MESSAGE_LENGTH = 10_000

DatadogStatus = Literal["firing", "resolved"]

DatadogSeverity = Literal["critical", "warning", "info"]

WEBHOOK_STATES: dict[str, tuple[DatadogStatus, DatadogSeverity]] = {
    "Triggered": ("firing", "critical"),
    "Warn": ("firing", "warning"),
    "Recovered": ("resolved", "info"),
}

TRANSITION_STATES: dict[str, tuple[DatadogStatus, DatadogSeverity]] = {
    "alert": ("firing", "critical"),
    "warning": ("firing", "warning"),
    "alert recovery": ("resolved", "info"),
    "warning recovery": ("resolved", "info"),
}

TRANSITIONS_QUERY = "source:alert @monitor.transition.transition_type:({})".format(
    " OR ".join(f'"{transition}"' for transition in TRANSITION_STATES)
)


class DatadogAlertData(WireModel):
    """A monitor's alert, warning or recovery, as the `task.event.data` of a `monitor_alert` run."""

    monitor_id: str
    title: str
    status: DatadogStatus
    severity: DatadogSeverity
    message: str
    tags: list[str]
    query: str
    url: str
    """The monitor's page in Datadog."""
    changed_at: str


def construct_app_url(site: str) -> str:
    return f"https://app.{site}" if len(site.split(".")) == 2 else f"https://{site}"


def construct_variable_name(name: str) -> str:
    return f"{name.upper().replace('-', '_')}_SECRET"


async def request_datadog(
    fetch: ConnectionFetch,
    path: str,
    *,
    method: str = "GET",
    body: JsonObject | None = None,
) -> Any:
    return await request_provider(fetch, "Datadog", path, method=method, body=body)


async def upsert_resource(
    fetch: ConnectionFetch, path: str, resource: JsonObject
) -> None:
    existing = await request_datadog(fetch, f"{path}/{resource['name']}")
    await request_datadog(
        fetch,
        f"{path}/{resource['name']}" if existing else path,
        method="PUT" if existing else "POST",
        body=resource,
    )


async def find_rule(fetch: ConnectionFetch, name: str) -> JsonObject | None:
    query = urlencode({"filters": json.dumps({"text": name})})
    rules = await request_datadog(fetch, f"{RULES_PATH}?{query}") or {}

    return next(
        (rule for rule in rules.get("data", []) if rule["attributes"]["name"] == name),
        None,
    )


async def upsert_rule(fetch: ConnectionFetch, name: str, scope: str) -> None:
    existing = await find_rule(fetch, name)
    attributes = {
        "name": name,
        "filter": {"scope": scope},
        "recipients": [f"webhook-{name}"],
    }

    await request_datadog(
        fetch,
        f"{RULES_PATH}/{existing['id']}" if existing else RULES_PATH,
        method="PATCH" if existing else "POST",
        body={
            "data": {
                "type": "monitor-notification-rule",
                **({"id": existing["id"]} if existing else {}),
                "attributes": attributes,
            }
        },
    )


async def read_site(connection: SecretConnection, context: TriggerContext) -> str:
    config = await context.connection_config(connection)

    return config.get("site", "datadoghq.com")


def subscribe_monitors(connection: SecretConnection) -> WebhookStep:
    async def subscribe(
        webhook: ScheduleWebhook, schedule: TriggerSchedule, context: TriggerContext
    ) -> None:
        fetch = context.connection_fetch(connection)
        site = await read_site(connection, context)
        variable = construct_variable_name(webhook.name)
        payload = {
            "eventId": "$ID",
            "monitorId": "$ALERT_ID",
            "transition": "$ALERT_TRANSITION",
            "title": "$EVENT_TITLE",
            "message": "$TEXT_ONLY_MSG",
            "date": "$DATE",
            "query": "$ALERT_QUERY",
            "tags": "$TAGS",
            "url": f"{construct_app_url(site)}/monitors/$ALERT_ID",
        }
        headers = {SUBSCRIPTION_HEADER: webhook.name, SECRET_HEADER: f"${variable}"}

        await upsert_resource(
            fetch,
            VARIABLES_PATH,
            {"name": variable, "value": webhook.secret, "is_secret": True},
        )
        await upsert_resource(
            fetch,
            WEBHOOKS_PATH,
            {
                "name": webhook.name,
                "url": webhook.url,
                "payload": json.dumps(payload),
                "custom_headers": json.dumps(headers),
                "encode_as": "json",
            },
        )
        await upsert_rule(fetch, webhook.name, schedule.config["scope"])

    return subscribe


def unsubscribe_monitors(connection: SecretConnection) -> WebhookStep:
    async def unsubscribe(
        webhook: ScheduleWebhook, _: TriggerSchedule, context: TriggerContext
    ) -> None:
        fetch = context.connection_fetch(connection)
        rule = await find_rule(fetch, webhook.name)
        if rule:
            await request_datadog(fetch, f"{RULES_PATH}/{rule['id']}", method="DELETE")

        await request_datadog(fetch, f"{WEBHOOKS_PATH}/{webhook.name}", method="DELETE")
        await request_datadog(
            fetch,
            f"{VARIABLES_PATH}/{construct_variable_name(webhook.name)}",
            method="DELETE",
        )

    return unsubscribe


def construct_alert_event(event_id: str, data: DatadogAlertData) -> TriggerEvent:
    return TriggerEvent(
        id=f"datadog:{data.monitor_id}:{event_id}",
        summary=truncate_summary(f"Datadog monitor {data.status}: {data.title}"),
        data=data.model_copy(
            update={"message": data.message[:MAX_MESSAGE_LENGTH]}
        ).model_dump(mode="json"),
    )


def read_datadog_webhook(payload: JsonObject) -> list[TriggerEvent]:
    state = WEBHOOK_STATES.get(payload.get("transition", ""))
    if not state or not payload.get("eventId") or not payload.get("monitorId"):
        return []

    status, severity = state
    changed_at = datetime.fromtimestamp(int(payload["date"]) / 1000, UTC)

    return [
        construct_alert_event(
            payload["eventId"],
            DatadogAlertData(
                monitor_id=payload["monitorId"],
                title=payload["title"],
                status=status,
                severity=severity,
                message=payload["message"],
                tags=[tag for tag in payload["tags"].split(",") if tag],
                query=payload["query"],
                url=payload["url"],
                changed_at=format_time(changed_at),
            ),
        )
    ]


async def list_events(
    fetch: ConnectionFetch, query: str, since: datetime
) -> list[JsonObject]:
    events: list[JsonObject] = []
    cursor: str | None = None
    for _ in range(MAX_EVENT_PAGES):
        search = {
            "filter[query]": query,
            "filter[from]": str(int(since.timestamp() * 1000)),
            "sort": "timestamp",
            "page[limit]": "1000",
            **({"page[cursor]": cursor} if cursor is not None else {}),
        }
        found = (
            await request_datadog(fetch, f"/api/v2/events?{urlencode(search)}") or {}
        )

        events.extend(found.get("data", []))
        cursor = found.get("meta", {}).get("page", {}).get("after")
        if cursor is None:
            break

    return events


def construct_transition_events(event: JsonObject, app_url: str) -> list[TriggerEvent]:
    attributes = event["attributes"]
    details = attributes.get("attributes", {})
    monitor = details.get("monitor", {})
    event_id = details.get("evt", {}).get("id")
    state = TRANSITION_STATES.get(
        monitor.get("transition", {}).get("transition_type", "")
    )
    if monitor.get("id") is None or event_id is None or not state:
        return []

    status, severity = state
    changed_at = datetime.fromisoformat(attributes["timestamp"])

    return [
        construct_alert_event(
            event_id,
            DatadogAlertData(
                monitor_id=str(monitor["id"]),
                title=details.get("title") or monitor.get("name", ""),
                status=status,
                severity=severity,
                message=attributes.get("message", ""),
                tags=attributes.get("tags", []),
                query=monitor.get("query", ""),
                url=f"{app_url}/monitors/{monitor['id']}",
                changed_at=format_time(changed_at),
            ),
        )
    ]


def reconcile_monitors(connection: SecretConnection) -> Reconcile:
    async def reconcile(
        since: datetime, schedule: TriggerSchedule, context: TriggerContext
    ) -> list[TriggerEvent]:
        fetch = context.connection_fetch(connection)
        app_url = construct_app_url(await read_site(connection, context))
        query = f"{TRANSITIONS_QUERY} ({schedule.config['scope']})"
        events = await list_events(fetch, query, since)

        return [
            alert
            for event in events
            for alert in construct_transition_events(event, app_url)
        ]

    return reconcile


def datadog_webhooks(*, secret: str) -> EventSource:
    """Reads the webhooks `datadog_triggers()` creates, for `agent.receive_events()` at the URL you passed it.

    It checks each request carries its schedule's secret in constant time, and responds to one that doesn't with a
    `401`.

    Args:
        secret: The secret you passed to `datadog_triggers()`.

    Returns:
        An event source for Datadog's webhooks.
    """
    return HeaderWebhooks("datadog", secret, read_datadog_webhook)


def datadog_triggers(
    connection: SecretConnection,
    *,
    url: str,
    secret: str,
    watermarks: WatermarkStore | None = None,
    poll_interval_minutes: float = 5,
    on_error: ErrorHandler = log_error,
) -> dict[str, Trigger]:
    """Triggers that run a schedule when a Datadog organization's monitors alert, for a skill whose connections include `connection`.

    The connection's application key needs the `events_read`, `manage_integrations` and
    `monitor_notification_rules_write` permissions. Each schedule gets its own webhook and notification rule, which
    Datadog sends to `url` for `datadog_webhooks()` to read, and a poll of the event stream for any webhook it loses.
    Both are removed once the schedule ends.

    Args:
        connection: The skill's Datadog connection.
        url: The public URL where your server passes Datadog's webhooks to `agent.receive_events()`.
        secret: A secret only your agent knows, which each schedule's webhook secret derives from.
        watermarks: Where the fallback polls keep each schedule's progress. Defaults to a `MemoryWatermarkStore`.
        poll_interval_minutes: How often the fallback polls look for transitions a webhook missed.
        on_error: Handles a failed fallback poll, which is tried again at the next interval. Defaults to logging it.

    Returns:
        The `monitor_alert` trigger, for a skill's `triggers`.
    """
    webhooks = ManagedWebhooks(
        url=url,
        secret=secret,
        watermarks=watermarks if watermarks is not None else MemoryWatermarkStore(),
        poll_interval_minutes=poll_interval_minutes,
        on_error=on_error,
    )
    subscriber = WebhookSubscriber(
        provider="datadog",
        description="A Datadog monitor whose tags match a scope alerts, warns or recovers",
        config={
            "type": "object",
            "properties": {
                "scope": {
                    "type": "string",
                    "minLength": 1,
                    "description": "The monitors to watch, by their tags, such as service:checkout AND env:prod",
                }
            },
            "required": ["scope"],
        },
        subscribe=subscribe_monitors(connection),
        unsubscribe=unsubscribe_monitors(connection),
        reconcile=reconcile_monitors(connection),
    )

    return {
        "monitor_alert": construct_managed_trigger(
            subscriber, webhooks, DatadogAlertData
        )
    }
