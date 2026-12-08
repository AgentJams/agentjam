import hashlib
import hmac
import json
from collections.abc import Iterator
from typing import Any

import httpx
import pytest
import respx

from agentjam import (
    Account,
    Agent,
    IncomingTask,
    MemoryRelay,
    OutgoingTask,
    Skill,
    TriggerChoice,
)
from agentjam._errors import AgentJamError
from agentjam._events import ReportedEvent, SourceRequest
from agentjam._types import JsonObject, Trigger
from agentjam._utils import resolve_value, spawn
from agentjam.sentry import SentryEventData, sentry_triggers, sentry_webhooks
from tests.helpers import drain, launch, read_json_config, wait_until
from tests.sources import AccountSource
from tests.webhooks import FakeContext, construct_schedule, settle

SECRET = "client-secret"

INTEGRATION = "fixer-app"

INSTALLATION = "inst-1"

MAX_DATA_BYTES = 64 * 1024

SENTRY_ACCOUNT = AccountSource(
    "sentry",
    ["event:read", "project:read", "org:read"],
    Account(id="acme"),
    "sntrys_token",
)

INSTALLATIONS = [
    {"app": {"uuid": "app-0", "slug": "other-app"}, "uuid": "inst-0"},
    {
        "app": {"uuid": "app-1", "slug": INTEGRATION},
        "organization": {"slug": "acme"},
        "uuid": INSTALLATION,
        "status": "installed",
    },
]

SENTRY_ACTOR = {"type": "application", "id": "sentry", "name": "Sentry"}


class FakeSentry:
    """Sentry's API for the acme organization, which installed the integration and has a shop project."""

    def __init__(self) -> None:
        self.requests: list[httpx.Request] = []

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)

        match request.url.path:
            case "/api/0/organizations/acme/sentry-app-installations/":
                return httpx.Response(200, json=INSTALLATIONS)

            case "/api/0/projects/acme/shop/":
                return httpx.Response(200, json={"id": "4501", "slug": "shop"})

            case _:
                return httpx.Response(404, text="Not Found")


@pytest.fixture
def sentry() -> Iterator[FakeSentry]:
    fake = FakeSentry()

    with respx.mock(assert_all_called=False) as router:
        router.route(url__regex=r"https://(us|de)\.sentry\.io/.*").mock(
            side_effect=fake.handle
        )
        yield fake


def construct_issue_payload(**overrides: Any) -> JsonObject:
    return {
        "action": "created",
        "installation": {"uuid": INSTALLATION},
        "data": {
            "issue": {
                "id": "1234",
                "shortId": "SHOP-1A",
                "title": "TypeError: cart is undefined",
                "project": {"id": "4501", "slug": "shop"},
            }
        },
        "actor": SENTRY_ACTOR,
        **overrides,
    }


def construct_error_payload(**error: Any) -> JsonObject:
    return {
        "action": "created",
        "installation": {"uuid": INSTALLATION},
        "data": {
            "error": {
                "event_id": "e1",
                "title": "ReferenceError: cart is not defined",
                "project": 4501,
                **error,
            }
        },
        "actor": SENTRY_ACTOR,
    }


def construct_metric_alert_payload() -> JsonObject:
    return {
        "action": "critical",
        "installation": {"uuid": INSTALLATION},
        "data": {
            "description_title": "Critical: Too many errors",
            "metric_alert": {
                "id": "4",
                "alert_rule": {
                    "id": "7",
                    "name": "Too many errors",
                    "projects": ["shop", "api"],
                },
            },
        },
        "actor": SENTRY_ACTOR,
    }


def construct_comment_payload() -> JsonObject:
    return {
        "action": "updated",
        "installation": {"uuid": INSTALLATION},
        "data": {
            "comment": "Looking into it",
            "project_slug": "shop",
            "comment_id": 99,
            "issue_id": 1234,
        },
        "actor": {"type": "user", "id": 1, "name": "carol"},
    }


def compute_bytes(value: object) -> int:
    return len(json.dumps(value, separators=(",", ":")).encode())


def sign_webhook(
    resource: str, payload: JsonObject, request_id: str | None = "r1"
) -> SourceRequest:
    """Signs a webhook request about `resource` as Sentry would."""
    body = json.dumps(payload)
    signature = hmac.new(SECRET.encode(), body.encode(), hashlib.sha256).hexdigest()
    headers = {"sentry-hook-resource": resource, "sentry-hook-signature": signature}
    if request_id is not None:
        headers["request-id"] = request_id

    return SourceRequest(headers=headers, body=body)


def remove_header(request: SourceRequest, name: str) -> SourceRequest:
    headers = {
        header: value for header, value in request.headers.items() if header != name
    }

    return SourceRequest(headers=headers, body=request.body)


async def read_events(request: SourceRequest) -> list[ReportedEvent]:
    received = await sentry_webhooks(secret=SECRET).receive(request)

    return [each for each in received.events if isinstance(each, ReportedEvent)]


async def read_event(resource: str, payload: JsonObject) -> ReportedEvent:
    [reported] = await read_events(sign_webhook(resource, payload))

    return reported


async def activate(
    name: str, config: JsonObject, integration: str | None = INTEGRATION
) -> list[str] | None:
    trigger: Trigger = sentry_triggers(SENTRY_ACCOUNT, integration=integration)[name]
    activation = await resolve_value(
        trigger.on_schedule_active(construct_schedule(config), FakeContext())
    )
    assert activation is not None

    return activation.event_keys


def test_offers_a_trigger_per_webhook_resource_alongside_error_reported() -> None:
    triggers = sentry_triggers(SENTRY_ACCOUNT, integration=INTEGRATION)

    assert sorted(triggers) == [
        "comment",
        "error",
        "error_reported",
        "event_alert",
        "issue",
        "metric_alert",
    ]
    assert read_json_config(triggers["issue"])["required"] == ["organization"]
    assert list(read_json_config(triggers["issue"])["properties"]) == [
        "region",
        "organization",
        "project",
        "actions",
    ]
    assert read_json_config(triggers["issue"])["properties"]["actions"]["items"] == {
        "type": "string",
        "enum": ["created", "resolved", "assigned", "archived", "unresolved"],
    }


async def test_subscribes_a_schedule_under_the_integrations_installation_in_its_organization(
    sentry: FakeSentry,
) -> None:
    keys = await activate("issue", {"organization": "acme"})

    assert keys == ["sentry:inst-1:issue"]
    assert [str(request.url) for request in sentry.requests] == [
        "https://us.sentry.io/api/0/organizations/acme/sentry-app-installations/"
    ]


async def test_narrows_a_schedule_to_its_actions_and_project_by_the_reference_each_resource_carries(
    sentry: FakeSentry,
) -> None:
    issue_keys = await activate(
        "issue",
        {"organization": "acme", "project": "shop", "actions": ["created", "resolved"]},
    )
    error_keys = await activate("error", {"organization": "acme", "project": "shop"})

    assert issue_keys == [
        "sentry:inst-1:issue.created:shop",
        "sentry:inst-1:issue.resolved:shop",
    ]
    assert error_keys == ["sentry:inst-1:error:4501"]


async def test_asks_the_organizations_region(sentry: FakeSentry) -> None:
    await activate("comment", {"region": "de", "organization": "acme"})

    assert [request.url.host for request in sentry.requests] == ["de.sentry.io"]


async def test_refuses_a_schedule_whose_organization_hasnt_installed_the_integration(
    sentry: FakeSentry,
) -> None:
    with pytest.raises(AgentJamError) as raised:
        await activate("issue", {"organization": "acme"}, integration="missing-app")

    assert str(raised.value) == (
        "The Sentry integration missing-app isn't installed in acme, so install it at "
        "https://sentry.io/sentry-apps/missing-app/external-install/"
    )


async def test_refuses_a_schedule_when_the_triggers_werent_given_the_integration() -> (
    None
):
    with pytest.raises(AgentJamError) as raised:
        await activate("issue", {"organization": "acme"}, integration=None)

    assert str(raised.value) == (
        "Pass your Sentry integration's slug to sentry_triggers() as `integration` to watch its webhooks"
    )


async def test_reports_what_sentry_answered_when_it_refuses_a_lookup(
    sentry: FakeSentry,
) -> None:
    with pytest.raises(AgentJamError) as raised:
        await activate("issue", {"organization": "acme", "project": "gone"})

    assert str(raised.value) == (
        "Sentry answered 404 for /api/0/projects/acme/gone/: Not Found"
    )


async def test_rejects_a_request_without_sentrys_signature() -> None:
    request = sign_webhook("issue", construct_issue_payload())
    forged = SourceRequest(
        headers={**request.headers, "sentry-hook-signature": "0" * 64},
        body=request.body,
    )

    for forgery in [forged, remove_header(request, "sentry-hook-signature")]:
        received = await sentry_webhooks(secret=SECRET).receive(forgery)

        assert (received.response.status, received.response.body) == (
            401,
            "Invalid Sentry signature",
        )
        assert received.events == []


async def test_reads_an_issue_webhook_under_its_resource_action_and_project() -> None:
    payload = construct_issue_payload()

    received = await sentry_webhooks(secret=SECRET).receive(
        sign_webhook("issue", payload)
    )

    [reported] = received.events
    assert isinstance(reported, ReportedEvent)
    assert received.response.status == 200
    assert reported.event_keys == [
        "sentry:inst-1:issue",
        "sentry:inst-1:issue.created",
        "sentry:inst-1:issue:shop",
        "sentry:inst-1:issue.created:shop",
    ]
    assert reported.event.id == "sentry:r1"
    assert reported.event.summary == (
        "Sentry issue created by Sentry: SHOP-1A TypeError: cart is undefined"
    )
    assert reported.event.data == {
        "resource": "issue",
        "action": "created",
        "requestId": "r1",
        "installation": INSTALLATION,
        "actor": "Sentry",
        "data": payload["data"],
    }
    assert SentryEventData.model_validate(reported.event.data).request_id == "r1"


async def test_files_an_error_under_its_projects_id_and_a_metric_alert_under_each_project() -> (
    None
):
    error = await read_event("error", construct_error_payload())
    alert = await read_event("metric_alert", construct_metric_alert_payload())

    assert error.event_keys == [
        "sentry:inst-1:error",
        "sentry:inst-1:error.created",
        "sentry:inst-1:error:4501",
        "sentry:inst-1:error.created:4501",
    ]
    assert error.event.summary == (
        "Sentry error created by Sentry: ReferenceError: cart is not defined"
    )
    assert alert.event_keys == [
        "sentry:inst-1:metric_alert",
        "sentry:inst-1:metric_alert.critical",
        "sentry:inst-1:metric_alert:shop",
        "sentry:inst-1:metric_alert.critical:shop",
        "sentry:inst-1:metric_alert:api",
        "sentry:inst-1:metric_alert.critical:api",
    ]
    assert alert.event.summary == (
        "Sentry metric_alert critical by Sentry: Critical: Too many errors"
    )


async def test_summarizes_a_webhook_without_an_actor_or_a_subject_by_its_resource_and_action() -> (
    None
):
    payload = construct_issue_payload(
        actor=None, data={"issue": {"project": {"slug": "shop"}}}
    )

    issue = await read_event("issue", payload)

    assert issue.event.summary == "Sentry issue created"
    assert issue.event.data is not None
    assert issue.event.data["actor"] is None


async def test_reads_a_comments_project_from_its_slug_and_its_actor_from_the_user() -> (
    None
):
    comment = await read_event("comment", construct_comment_payload())

    assert comment.event_keys == [
        "sentry:inst-1:comment",
        "sentry:inst-1:comment.updated",
        "sentry:inst-1:comment:shop",
        "sentry:inst-1:comment.updated:shop",
    ]
    assert comment.event.summary == "Sentry comment updated by carol: Looking into it"
    assert comment.event.data is not None
    assert comment.event.data["actor"] == "carol"


async def test_leaves_the_largest_fields_of_an_oversized_resource_out_of_its_data() -> (
    None
):
    breadcrumbs = {"values": ["y" * 20_000]}
    payload = construct_error_payload(
        exception={"values": ["x" * 90_000]}, breadcrumbs=breadcrumbs
    )

    error = await read_event("error", payload)

    data = error.event.data
    assert data is not None
    assert data["omitted"] == ["exception"]
    assert data["data"]["error"]["event_id"] == "e1"
    assert data["data"]["error"]["breadcrumbs"] == breadcrumbs
    assert "exception" not in data["data"]["error"]
    assert compute_bytes(data) <= MAX_DATA_BYTES


@pytest.mark.parametrize(
    "request_",
    [
        sign_webhook("seer", construct_issue_payload()),
        remove_header(
            sign_webhook("issue", construct_issue_payload()), "sentry-hook-resource"
        ),
        sign_webhook("issue", construct_issue_payload(), None),
        sign_webhook("issue", construct_issue_payload(installation=None)),
    ],
    ids=[
        "a resource without a trigger",
        "a request without a resource",
        "a request without an id",
        "a request without an installation",
    ],
)
async def test_reads_no_events_from_requests_it_doesnt_watch(
    request_: SourceRequest,
) -> None:
    assert await read_events(request_) == []


async def test_runs_an_issue_schedule_once_per_webhook_request_even_when_sentry_retries_it(
    sentry: FakeSentry,
) -> None:
    relay = MemoryRelay()
    actions: list[str] = []
    triggers = sentry_triggers(SENTRY_ACCOUNT, integration=INTEGRATION)

    async def triage(task: IncomingTask, agent: Agent) -> str:
        assert task.event is not None
        actions.append(SentryEventData.model_validate(task.event.data).action)

        return "Triaged"

    skill = Skill(
        name="triage",
        description="Triages new Sentry issues",
        triggers={"issue": triggers["issue"]},
        connections=[SENTRY_ACCOUNT],
    )
    triager = await launch("triager", network=relay, skills=[skill], on_task=triage)
    alice = await launch("alice", network=relay)
    schedule = await alice.schedule(
        "triager",
        "Triage new issues",
        skill="triage",
        trigger=TriggerChoice(
            name="issue", config={"organization": "acme", "actions": ["created"]}
        ),
    )

    runs: list[OutgoingTask] = []
    spawn(drain(schedule.runs(), runs))
    await settle()
    webhooks = sentry_webhooks(secret=SECRET)
    created = sign_webhook("issue", construct_issue_payload())
    resolved = sign_webhook("issue", construct_issue_payload(action="resolved"), "r2")

    await triager.receive_events(webhooks, created)
    await triager.receive_events(webhooks, created)
    await triager.receive_events(webhooks, resolved)
    await wait_until(lambda: len(actions) == 1)
    await settle()

    assert [run.event.id for run in runs if run.event] == ["sentry:r1"]
    assert actions == ["created"]

    await triager.close()
    await alice.close()
