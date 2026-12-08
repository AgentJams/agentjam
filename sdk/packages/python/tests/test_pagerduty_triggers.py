import json
from collections.abc import Iterator
from typing import Any

import httpx
import pytest
import respx

from agentjam._errors import AgentJamError
from agentjam._events import ReportedEvent, SourceRequest
from agentjam._types import Account, JsonObject, TriggerActivation
from agentjam._utils import resolve_value
from agentjam.pagerduty import (
    PAGERDUTY_INCIDENT_EVENTS,
    PagerDutyIncidentData,
    pagerduty_triggers,
    pagerduty_webhooks,
)
from tests.helpers import assert_events_parsed
from tests.sources import AccountSource
from tests.webhooks import FakeContext, construct_schedule

SECRET = "agent-secret"

URL = "https://agent.example/webhooks/pagerduty"

PAGERDUTY_ACCOUNT = AccountSource(
    "pagerduty",
    ["webhook_subscriptions.read", "webhook_subscriptions.write"],
    Account(id="acme"),
)

INCIDENT = pagerduty_triggers(PAGERDUTY_ACCOUNT, url=URL, secret=SECRET)["incident"]


class FakePagerDuty:
    """PagerDuty's API for one account, listing its webhook subscriptions a page at a time."""

    def __init__(self, others: int = 0) -> None:
        self.subscriptions: list[JsonObject] = [
            {"id": f"OTHER{index}", "description": f"other-{index}"}
            for index in range(others)
        ]
        self.requests: list[httpx.Request] = []
        self.failure: httpx.Response | None = None

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if self.failure:
            return self.failure

        match request.method:
            case "GET":
                offset = int(request.url.params["offset"])
                limit = int(request.url.params["limit"])

                return httpx.Response(
                    200,
                    json={
                        "webhook_subscriptions": self.subscriptions[
                            offset : offset + limit
                        ],
                        "more": offset + limit < len(self.subscriptions),
                    },
                )

            case "DELETE":
                id = request.url.path.split("/")[-1]
                self.subscriptions = [s for s in self.subscriptions if s["id"] != id]

                return httpx.Response(204)

            case _:
                created = json.loads(request.content)["webhook_subscription"]
                self.subscriptions.append(
                    {**created, "id": f"SUB{len(self.subscriptions)}"}
                )

                return httpx.Response(201, json={"webhook_subscription": created})

    def find_own(self) -> JsonObject:
        return next(
            s for s in self.subscriptions if s["description"].startswith("agentjam-")
        )


@pytest.fixture
def pagerduty() -> Iterator[FakePagerDuty]:
    fake = FakePagerDuty()

    with respx.mock(assert_all_called=False) as router:
        router.route(host="api.pagerduty.com").mock(
            side_effect=lambda r: fake.handle(r)
        )
        yield fake


async def activate(config: JsonObject | None = None) -> TriggerActivation:
    triggers = pagerduty_triggers(PAGERDUTY_ACCOUNT, url=URL, secret=SECRET)
    activation = await resolve_value(
        triggers["incident"].on_schedule_active(
            construct_schedule(config or {}), FakeContext()
        )
    )
    assert isinstance(activation, TriggerActivation)

    return activation


def read_headers(subscription: JsonObject) -> dict[str, str]:
    return {
        header["name"]: header["value"]
        for header in subscription["delivery_method"]["custom_headers"]
    }


def construct_payload(**overrides: Any) -> JsonObject:
    return {
        "event": {
            "id": "01DEN9ZX0MP8UZ2N2ST7Z9PAPJ",
            "event_type": "incident.acknowledged",
            "resource_type": "incident",
            "occurred_at": "2026-11-26T20:00:00.000Z",
            "agent": {"id": "PUSER01", "summary": "Alice", "type": "user_reference"},
            "data": {
                "id": "PINC001",
                "type": "incident",
                "title": "Checkout is down",
                "status": "acknowledged",
                "html_url": "https://acme.pagerduty.com/incidents/PINC001",
            },
            **overrides,
        }
    }


async def test_subscribes_each_schedule_to_every_incident_event_carrying_its_own_name_and_secret(
    pagerduty: FakePagerDuty,
) -> None:
    activation = await activate()
    own = pagerduty.find_own()
    headers = read_headers(own)

    assert activation.event_keys == [f"pagerduty:{own['description']}"]
    assert own["events"] == list(PAGERDUTY_INCIDENT_EVENTS)
    assert own["filter"] == {"type": "account_reference"}
    assert own["delivery_method"]["url"] == URL
    assert headers["x-agentjam-subscription"] == own["description"]
    assert len(headers["x-agentjam-secret"]) == 64
    assert pagerduty.requests[0].headers["authorization"] == "Bearer token"


@pytest.mark.parametrize(
    ("config", "filter"),
    [
        ({"service": "PSVC001"}, {"type": "service_reference", "id": "PSVC001"}),
        ({"team": "PTEAM01"}, {"type": "team_reference", "id": "PTEAM01"}),
    ],
    ids=["service", "team"],
)
async def test_narrows_the_subscription(
    pagerduty: FakePagerDuty, config: JsonObject, filter: JsonObject
) -> None:
    await activate({**config, "events": ["incident.triggered"]})

    assert pagerduty.find_own()["events"] == ["incident.triggered"]
    assert pagerduty.find_own()["filter"] == filter


async def test_replaces_the_schedules_subscription_when_it_activates_again_past_the_first_page(
    pagerduty: FakePagerDuty,
) -> None:
    pagerduty.subscriptions = FakePagerDuty(150).subscriptions

    await activate()
    await activate()

    assert len(pagerduty.subscriptions) == 151


async def test_removes_the_subscription_once_the_schedule_ends(
    pagerduty: FakePagerDuty,
) -> None:
    activation = await activate()
    assert activation.stop is not None

    await resolve_value(activation.stop("ended"))

    assert pagerduty.subscriptions == []


async def test_explains_a_request_pagerduty_refuses(pagerduty: FakePagerDuty) -> None:
    pagerduty.failure = httpx.Response(403, text="Forbidden")

    with pytest.raises(
        AgentJamError,
        match=r"PagerDuty answered 403 for /webhook_subscriptions\?limit=100&offset=0: Forbidden",
    ):
        await activate()


async def test_reads_an_incident_webhook_carrying_the_schedules_secret_under_the_key_it_subscribed_to(
    pagerduty: FakePagerDuty,
) -> None:
    activation = await activate()
    payload = construct_payload()

    delivery = await pagerduty_webhooks(secret=SECRET).receive(
        SourceRequest(
            headers=read_headers(pagerduty.find_own()), body=json.dumps(payload)
        )
    )
    [reported] = delivery.events
    assert isinstance(reported, ReportedEvent)

    assert delivery.response.status == 200
    assert reported.event_keys == activation.event_keys
    assert reported.event.id == "pagerduty:01DEN9ZX0MP8UZ2N2ST7Z9PAPJ"
    assert (
        PagerDutyIncidentData.model_validate(reported.event.data).event_type
        == "incident.acknowledged"
    )
    assert (
        reported.event.summary
        == "PagerDuty incident acknowledged by Alice: Checkout is down"
    )
    assert reported.event.data == {
        "eventType": "incident.acknowledged",
        "occurredAt": "2026-11-26T20:00:00.000Z",
        "agent": "Alice",
        "incident": payload["event"]["data"],
    }
    assert_events_parsed(INCIDENT, delivery.events)


async def test_names_a_multi_word_change_without_an_agent_and_reads_a_ping_as_no_event(
    pagerduty: FakePagerDuty,
) -> None:
    await activate()
    headers = read_headers(pagerduty.find_own())
    webhooks = pagerduty_webhooks(secret=SECRET)

    added = await webhooks.receive(
        SourceRequest(
            headers=headers,
            body=json.dumps(
                construct_payload(event_type="incident.responder.added", agent=None)
            ),
        )
    )
    pinged = await webhooks.receive(
        SourceRequest(
            headers=headers, body=json.dumps(construct_payload(event_type="pagey.ping"))
        )
    )
    [reported] = added.events
    assert isinstance(reported, ReportedEvent)

    assert (
        reported.event.summary == "PagerDuty incident responder added: Checkout is down"
    )
    assert pinged.events == []
    assert_events_parsed(INCIDENT, added.events)


async def test_rejects_a_webhook_carrying_another_secret() -> None:
    delivery = await pagerduty_webhooks(secret=SECRET).receive(
        SourceRequest(
            headers={
                "x-agentjam-subscription": "agentjam-0",
                "x-agentjam-secret": "wrong",
            },
            body=json.dumps(construct_payload()),
        )
    )

    assert delivery.response.status == 401
