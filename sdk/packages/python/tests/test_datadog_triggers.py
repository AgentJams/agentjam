import json
import re
from collections.abc import Mapping
from datetime import UTC, datetime
from typing import Any

import httpx
import pytest

from agentjam._events import ReportedEvent, SourceRequest
from agentjam._types import (
    ConnectionFetch,
    JsonObject,
    SecretConnection,
    StopReason,
    TriggerActivation,
)
from agentjam._utils import format_time, resolve_value
from agentjam.datadog import (
    DatadogAlertData,
    datadog_connection,
    datadog_triggers,
    datadog_webhooks,
)
from tests.helpers import assert_events_parsed, wait_until
from tests.webhooks import FakeContext, construct_schedule

SECRET = "agent-secret"

URL = "https://agent.example/webhooks/datadog"

SCOPE = "service:checkout AND env:prod"

CONNECTION = datadog_connection()

MONITOR_ALERT = datadog_triggers(CONNECTION, url=URL, secret=SECRET)["monitor_alert"]

WEBHOOKS_PATH = "/api/v1/integration/webhooks/configuration/webhooks"

VARIABLES_PATH = "/api/v1/integration/webhooks/configuration/custom-variables"

RULES_PATH = "/api/v2/monitor/notification_rule"


class FakeDatadog:
    """Datadog's API for one organization, keeping the webhooks, variables and notification rules it's sent."""

    def __init__(self, events: list[JsonObject] | None = None) -> None:
        self.webhooks: dict[str, JsonObject] = {}
        self.variables: dict[str, JsonObject] = {}
        self.rules: dict[str, JsonObject] = {}
        self.requests: list[httpx.Request] = []
        self.events = events or []
        self.failure: httpx.Response | None = None

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        path = request.url.path
        body = json.loads(request.content) if request.content else {}

        if path == "/api/v2/events":
            return self.failure or httpx.Response(200, json={"data": self.events})

        if path.startswith(RULES_PATH):
            return self.answer_rule(request.method, path.removeprefix(RULES_PATH), body)

        store = self.webhooks if path.startswith(WEBHOOKS_PATH) else self.variables
        base = WEBHOOKS_PATH if path.startswith(WEBHOOKS_PATH) else VARIABLES_PATH
        name = path.removeprefix(base).removeprefix("/") or None

        return self.answer_resource(store, request.method, name, body)

    @staticmethod
    def answer_resource(
        store: dict[str, JsonObject], method: str, name: str | None, body: JsonObject
    ) -> httpx.Response:
        found = store.get(name) if name else None
        if method == "POST" or (method == "PUT" and found):
            store[body["name"]] = body
        if method == "DELETE" and name:
            store.pop(name, None)
        if method != "POST" and not found:
            return httpx.Response(404, text="Not Found")

        return httpx.Response(200, json={} if method == "DELETE" else found or body)

    def answer_rule(self, method: str, suffix: str, body: JsonObject) -> httpx.Response:
        if method == "GET":
            rules = [{"id": id, "attributes": rule} for id, rule in self.rules.items()]

            return httpx.Response(200, json={"data": rules})

        rule_id = suffix.removeprefix("/") or f"rule-{len(self.rules) + 1}"
        if method == "DELETE":
            self.rules.pop(rule_id)
        else:
            self.rules[rule_id] = body["data"]["attributes"]

        return httpx.Response(200, json={"data": {"id": rule_id}})

    async def fetch(
        self,
        url: str,
        *,
        method: str = "GET",
        headers: Mapping[str, str] | None = None,
        content: bytes | str | None = None,
        json: Any = None,
    ) -> httpx.Response:
        async with httpx.AsyncClient(
            base_url="https://api.datadoghq.eu",
            transport=httpx.MockTransport(self.handle),
        ) as client:
            return await client.request(
                method, url, headers=headers, content=content, json=json
            )


class DatadogContext(FakeContext):
    def __init__(self, datadog: FakeDatadog, site: str = "datadoghq.eu") -> None:
        super().__init__()
        self._datadog = datadog
        self._site = site

    def connection_fetch(self, connection: SecretConnection) -> ConnectionFetch:
        return self._datadog.fetch

    async def connection_config(self, connection: SecretConnection) -> dict[str, str]:
        return {"site": self._site}


async def activate(
    context: DatadogContext, errors: list[Exception] | None = None
) -> TriggerActivation:
    triggers = datadog_triggers(
        CONNECTION,
        url=URL,
        secret=SECRET,
        on_error=(errors if errors is not None else []).append,
    )
    activation = await resolve_value(
        triggers["monitor_alert"].on_schedule_active(
            construct_schedule({"scope": SCOPE}), context
        )
    )
    assert isinstance(activation, TriggerActivation)

    return activation


async def stop(activation: TriggerActivation, reason: StopReason) -> None:
    assert activation.stop is not None
    await resolve_value(activation.stop(reason))


def read_name(activation: TriggerActivation) -> str:
    assert activation.event_keys is not None

    return activation.event_keys[0].split(":")[1]


def construct_payload(**overrides: str) -> JsonObject:
    return {
        "eventId": "7001",
        "monitorId": "42",
        "transition": "Triggered",
        "title": "[Triggered] Checkout latency is high",
        "message": "p99 latency is above 2s",
        "date": "1795700000000",
        "query": "avg(last_5m):avg:checkout.latency{env:prod} > 2",
        "tags": "service:checkout,env:prod",
        "url": "https://app.datadoghq.eu/monitors/42",
        **overrides,
    }


def construct_request(
    datadog: FakeDatadog, name: str, payload: JsonObject
) -> SourceRequest:
    secret = next(iter(datadog.variables.values()))["value"]

    return SourceRequest(
        headers={"x-agentjam-subscription": name, "x-agentjam-secret": secret},
        body=json.dumps(payload),
    )


async def test_gives_each_schedule_its_own_webhook_secret_and_notification_rule_for_the_scope() -> (
    None
):
    datadog = FakeDatadog()

    activation = await activate(DatadogContext(datadog))
    name = read_name(activation)
    webhook = datadog.webhooks[name]
    variable = next(iter(datadog.variables.values()))

    assert activation.event_keys == [f"datadog:{name}"]
    assert re.fullmatch(r"agentjam-[0-9a-f]{16}", name)
    assert webhook["url"] == URL
    assert json.loads(webhook["custom_headers"]) == {
        "x-agentjam-subscription": name,
        "x-agentjam-secret": f"${variable['name']}",
    }
    assert json.loads(webhook["payload"])["url"] == (
        "https://app.datadoghq.eu/monitors/$ALERT_ID"
    )
    assert variable["is_secret"] is True
    assert list(datadog.rules.values()) == [
        {"name": name, "filter": {"scope": SCOPE}, "recipients": [f"webhook-{name}"]}
    ]

    await stop(activation, "closing")


async def test_links_a_monitor_on_a_regional_site_under_the_site_itself() -> None:
    datadog = FakeDatadog()

    activation = await activate(DatadogContext(datadog, "us3.datadoghq.com"))
    webhook = next(iter(datadog.webhooks.values()))

    assert json.loads(webhook["payload"])["url"] == (
        "https://us3.datadoghq.com/monitors/$ALERT_ID"
    )

    await stop(activation, "closing")


async def test_updates_the_schedules_webhook_in_place_when_it_activates_again() -> None:
    datadog = FakeDatadog()

    await stop(await activate(DatadogContext(datadog)), "closing")
    await stop(await activate(DatadogContext(datadog)), "closing")

    assert (len(datadog.webhooks), len(datadog.variables), len(datadog.rules)) == (
        1,
        1,
        1,
    )
    assert "PATCH" in [request.method for request in datadog.requests]


async def test_removes_the_webhook_secret_and_rule_once_the_schedule_ends_but_not_on_a_handover() -> (
    None
):
    datadog = FakeDatadog()
    activation = await activate(DatadogContext(datadog))

    await stop(activation, "handover")
    kept = len(datadog.webhooks)
    await stop(activation, "ended")

    assert kept == 1
    assert (datadog.webhooks, datadog.variables, datadog.rules) == ({}, {}, {})


async def test_reads_a_webhook_carrying_the_schedules_secret_under_the_key_it_subscribed_to() -> (
    None
):
    datadog = FakeDatadog()
    activation = await activate(DatadogContext(datadog))
    name = read_name(activation)

    delivery = await datadog_webhooks(secret=SECRET).receive(
        construct_request(datadog, name, construct_payload())
    )

    [reported] = delivery.events
    assert isinstance(reported, ReportedEvent)
    event = reported.event

    assert delivery.response.status == 200
    assert reported.event_keys == [f"datadog:{name}"]
    assert event.id == "datadog:42:7001"
    assert DatadogAlertData.model_validate(event.data).monitor_id == "42"
    assert (
        event.summary == "Datadog monitor firing: [Triggered] Checkout latency is high"
    )
    assert event.data == {
        "monitorId": "42",
        "title": "[Triggered] Checkout latency is high",
        "status": "firing",
        "severity": "critical",
        "message": "p99 latency is above 2s",
        "tags": ["service:checkout", "env:prod"],
        "query": "avg(last_5m):avg:checkout.latency{env:prod} > 2",
        "url": "https://app.datadoghq.eu/monitors/42",
        "changedAt": format_time(datetime.fromtimestamp(1795700000, UTC)),
    }
    assert_events_parsed(MONITOR_ALERT, delivery.events)

    await stop(activation, "closing")


@pytest.mark.parametrize(
    "headers",
    [{"x-agentjam-secret": "wrong"}, {}],
    ids=["another schedules secret", "no secret"],
)
async def test_rejects_a_webhook_without_its_schedules_secret(
    headers: dict[str, str],
) -> None:
    delivery = await datadog_webhooks(secret=SECRET).receive(
        SourceRequest(
            headers={"x-agentjam-subscription": "agentjam-0000000000000000", **headers},
            body=json.dumps(construct_payload()),
        )
    )

    assert (delivery.response.status, delivery.response.body) == (
        401,
        "Invalid webhook secret",
    )
    assert delivery.events == []


async def test_reads_renotifications_and_test_notifications_as_no_event() -> None:
    datadog = FakeDatadog()
    activation = await activate(DatadogContext(datadog))
    name = read_name(activation)
    webhooks = datadog_webhooks(secret=SECRET)

    renotified = await webhooks.receive(
        construct_request(datadog, name, construct_payload(transition="Re-Triggered"))
    )
    tested = await webhooks.receive(
        construct_request(datadog, name, construct_payload(eventId=""))
    )

    assert renotified.events == []
    assert tested.events == []

    await stop(activation, "closing")


async def test_polls_the_event_stream_for_transitions_a_lost_webhook_would_miss() -> (
    None
):
    datadog = FakeDatadog(
        [
            {
                "attributes": {
                    "timestamp": "2026-11-26T20:00:00.000Z",
                    "message": "Recovered",
                    "tags": ["service:checkout"],
                    "attributes": {
                        "title": "[Recovered] Checkout latency is high",
                        "evt": {"id": "7002"},
                        "monitor": {
                            "id": 42,
                            "query": "avg:checkout.latency",
                            "transition": {"transition_type": "alert recovery"},
                        },
                    },
                }
            },
            {"attributes": {"timestamp": "2026-11-26T20:00:00.000Z", "attributes": {}}},
        ]
    )
    context = DatadogContext(datadog)

    activation = await activate(context)
    await wait_until(lambda: bool(context.fired))
    await stop(activation, "closing")
    poll = next(r for r in datadog.requests if r.url.path == "/api/v2/events")

    assert f"({SCOPE})" in poll.url.params["filter[query]"]
    assert [event.id for event in context.fired] == ["datadog:42:7002"]
    assert context.fired[0].data is not None
    assert context.fired[0].data["status"] == "resolved"
    assert context.fired[0].data["url"] == "https://app.datadoghq.eu/monitors/42"
    assert_events_parsed(MONITOR_ALERT, context.fired)


async def test_reports_a_failed_poll_to_on_error() -> None:
    datadog = FakeDatadog()
    datadog.failure = httpx.Response(429, text="rate limited")
    errors: list[Exception] = []

    activation = await activate(DatadogContext(datadog), errors)
    await wait_until(lambda: bool(errors))
    await stop(activation, "closing")

    assert "Datadog answered 429 for /api/v2/events" in str(errors[0])
