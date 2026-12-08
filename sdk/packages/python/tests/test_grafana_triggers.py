import hashlib
import hmac
import json
import time
from collections.abc import Mapping
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx
import pytest

from agentjam._errors import AgentJamError
from agentjam._events import ReportedEvent, SourceRequest
from agentjam._types import (
    ConnectionFetch,
    JsonObject,
    SecretConnection,
    StopReason,
    TriggerActivation,
)
from agentjam._utils import format_time, resolve_value
from agentjam.grafana import (
    GrafanaAlertData,
    grafana_connection,
    grafana_triggers,
    grafana_webhooks,
)
from tests.helpers import assert_events_parsed, wait_until
from tests.webhooks import FakeContext, construct_schedule

SECRET = "agent-secret"

URL = "https://agent.example/webhooks/grafana"

CONNECTION = grafana_connection()

ALERT = grafana_triggers(CONNECTION, url=URL, secret=SECRET)["alert"]

CONTACT_POINTS_PATH = "/api/v1/provisioning/contact-points"

POLICIES_PATH = "/api/v1/provisioning/policies"

TEAM_ROUTE: JsonObject = {
    "receiver": "team-oncall",
    "object_matchers": [["team", "=", "web"]],
}

FIRING: JsonObject = {
    "labels": {
        "alertname": "HighLatency",
        "service": "checkout",
        "__alert_rule_uid__": "rule-1",
    },
    "annotations": {"summary": "p99 latency is above 2s"},
    "startsAt": "2026-11-26T20:00:00.000Z",
    "endsAt": "0001-01-01T00:00:00Z",
    "fingerprint": "f1",
    "generatorURL": "https://acme.grafana.net/alerting/grafana/rule-1/view",
}


class FakeGrafana:
    """Grafana's API for one instance, keeping its contact points and notification policy tree."""

    def __init__(self, alerts: list[JsonObject] | None = None) -> None:
        self.contact_points: dict[str, JsonObject] = {}
        self.policies: JsonObject = {"receiver": "default", "routes": [TEAM_ROUTE]}
        self.requests: list[httpx.Request] = []
        self.alerts = alerts or []

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        path = request.url.path
        body = json.loads(request.content) if request.content else {}

        if path == POLICIES_PATH:
            if request.method == "PUT":
                self.policies = body

            return httpx.Response(200, json=self.policies)

        if path.startswith("/api/alertmanager/"):
            return httpx.Response(200, json=self.alerts)

        if request.method == "GET":
            name = request.url.params.get("name")
            found = [p for p in self.contact_points.values() if p["name"] == name]

            return httpx.Response(200, json=found)

        if request.method == "DELETE":
            self.contact_points.pop(path.removeprefix(f"{CONTACT_POINTS_PATH}/"))
        else:
            self.contact_points[body["uid"]] = body

        return httpx.Response(200, json=body)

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
            base_url="https://acme.grafana.net",
            transport=httpx.MockTransport(self.handle),
        ) as client:
            return await client.request(
                method, url, headers=headers, content=content, json=json
            )


class GrafanaContext(FakeContext):
    def __init__(self, grafana: FakeGrafana) -> None:
        super().__init__()
        self._grafana = grafana

    def connection_fetch(self, connection: SecretConnection) -> ConnectionFetch:
        return self._grafana.fetch

    async def connection_config(self, connection: SecretConnection) -> dict[str, str]:
        return {"baseUrl": "https://acme.grafana.net"}


async def activate(
    context: GrafanaContext, config: JsonObject | None = None
) -> TriggerActivation:
    triggers = grafana_triggers(
        CONNECTION, url=URL, secret=SECRET, on_error=lambda _: None
    )
    activation = await resolve_value(
        triggers["alert"].on_schedule_active(construct_schedule(config or {}), context)
    )
    assert isinstance(activation, TriggerActivation)

    return activation


async def stop(activation: TriggerActivation, reason: StopReason) -> None:
    assert activation.stop is not None
    await resolve_value(activation.stop(reason))


def read_name(activation: TriggerActivation) -> str:
    assert activation.event_keys is not None

    return activation.event_keys[0].split(":")[1]


def construct_signed_request(
    webhook_secret: str, payload: JsonObject, timestamp: str | None = None
) -> SourceRequest:
    signed_at = timestamp or str(int(time.time()))
    body = json.dumps(payload)
    signature = hmac.new(
        webhook_secret.encode(), f"{signed_at}:{body}".encode(), hashlib.sha256
    ).hexdigest()

    return SourceRequest(
        headers={
            "x-grafana-alerting-signature": signature,
            "x-grafana-alerting-timestamp": signed_at,
        },
        body=body,
    )


def compute_started_at(alert: JsonObject) -> int:
    return int(datetime.fromisoformat(alert["startsAt"]).timestamp() * 1000)


async def test_gives_each_schedule_its_own_signed_contact_point_routed_the_alerts_it_matches_first() -> (
    None
):
    grafana = FakeGrafana()

    activation = await activate(
        GrafanaContext(grafana), {"matchers": 'service="checkout", env=~"prod|staging"'}
    )
    name = read_name(activation)
    contact_point = grafana.contact_points[name]

    assert activation.event_keys == [f"grafana:{name}"]
    assert contact_point["type"] == "webhook"
    assert contact_point["settings"]["url"] == URL
    assert contact_point["settings"]["hmacConfig"]["secret"]
    assert grafana.policies["routes"] == [
        {
            "receiver": name,
            "object_matchers": [
                ["service", "=", "checkout"],
                ["env", "=~", "prod|staging"],
            ],
            "continue": True,
        },
        TEAM_ROUTE,
    ]

    await stop(activation, "closing")


async def test_updates_the_schedules_contact_point_and_route_in_place_when_it_activates_again() -> (
    None
):
    grafana = FakeGrafana()

    await stop(await activate(GrafanaContext(grafana)), "closing")
    await stop(await activate(GrafanaContext(grafana)), "closing")

    assert len(grafana.contact_points) == 1
    assert len(grafana.policies["routes"]) == 2
    assert "PUT" in [request.method for request in grafana.requests]


async def test_refuses_matchers_it_cant_read() -> None:
    with pytest.raises(AgentJamError, match="Grafana matchers must be label matchers"):
        await activate(GrafanaContext(FakeGrafana()), {"matchers": "not a matcher"})


async def test_removes_the_route_and_contact_point_once_the_schedule_ends() -> None:
    grafana = FakeGrafana()
    activation = await activate(GrafanaContext(grafana))

    await stop(activation, "ended")

    assert grafana.contact_points == {}
    assert grafana.policies["routes"] == [TEAM_ROUTE]


async def test_reads_each_alert_of_a_signed_webhook_under_the_key_its_schedule_subscribed_to() -> (
    None
):
    grafana = FakeGrafana()
    activation = await activate(GrafanaContext(grafana))
    name = read_name(activation)
    webhook_secret = grafana.contact_points[name]["settings"]["hmacConfig"]["secret"]
    resolved = {
        **FIRING,
        "fingerprint": "f2",
        "generatorURL": "",
        "endsAt": "2026-11-26T21:00:00.000Z",
    }

    delivery = await grafana_webhooks(secret=SECRET).receive(
        construct_signed_request(
            webhook_secret,
            {
                "receiver": name,
                "alerts": [
                    {**FIRING, "status": "firing"},
                    {**resolved, "status": "resolved"},
                ],
            },
        )
    )
    first, second = delivery.events
    assert isinstance(first, ReportedEvent)
    assert isinstance(second, ReportedEvent)

    assert delivery.response.status == 200
    assert first.event_keys == [f"grafana:{name}"]
    assert first.event.id == f"grafana:f1:{compute_started_at(FIRING)}:firing"
    assert first.event.summary == "Grafana alert firing: HighLatency"
    assert first.event.data == {
        "status": "firing",
        "title": "HighLatency",
        "labels": {"alertname": "HighLatency", "service": "checkout"},
        "annotations": FIRING["annotations"],
        "fingerprint": "f1",
        "startsAt": FIRING["startsAt"],
        "endsAt": FIRING["endsAt"],
        "url": FIRING["generatorURL"],
    }
    assert second.event.id == f"grafana:f2:{compute_started_at(FIRING)}:resolved"
    assert second.event.data is not None
    assert "url" not in second.event.data
    assert (
        GrafanaAlertData.model_validate(second.event.data).ends_at == resolved["endsAt"]
    )
    assert_events_parsed(ALERT, delivery.events)

    await stop(activation, "closing")


@pytest.mark.parametrize(
    "request_",
    [
        construct_signed_request("wrong", {"receiver": "agentjam-0", "alerts": []}),
        construct_signed_request(
            "wrong", {"receiver": "agentjam-0", "alerts": []}, "1000"
        ),
        SourceRequest(
            headers={"x-grafana-alerting-timestamp": str(int(time.time()))},
            body="<html>",
        ),
        SourceRequest(headers={"x-grafana-alerting-timestamp": "soon"}, body="{}"),
    ],
    ids=[
        "another schedules secret",
        "a stale timestamp",
        "a body that isnt json",
        "no time",
    ],
)
async def test_rejects_a_webhook_it_cant_verify(request_: SourceRequest) -> None:
    delivery = await grafana_webhooks(secret=SECRET).receive(request_)

    assert (delivery.response.status, delivery.response.body) == (
        401,
        "Invalid Grafana signature",
    )
    assert delivery.events == []


async def test_polls_the_firing_alerts_it_matches_for_any_a_lost_webhook_would_miss() -> (
    None
):
    now = datetime.now(UTC)
    grafana = FakeGrafana(
        [
            {
                **FIRING,
                "fingerprint": "late",
                "startsAt": format_time(now + timedelta(minutes=1)),
            },
            {**FIRING, "fingerprint": "old", "startsAt": "2020-01-01T00:00:00.000Z"},
            {**FIRING, "startsAt": format_time(now + timedelta(seconds=1))},
        ]
    )
    context = GrafanaContext(grafana)

    activation = await activate(context, {"matchers": 'service="checkout"'})
    await wait_until(lambda: len(context.fired) == 2)
    await stop(activation, "closing")
    poll = next(
        r for r in grafana.requests if r.url.path.startswith("/api/alertmanager/")
    )

    assert poll.url.params.get_list("filter") == ['service="checkout"']
    assert [event.data and event.data["fingerprint"] for event in context.fired] == [
        "f1",
        "late",
    ]
    assert_events_parsed(ALERT, context.fired)
