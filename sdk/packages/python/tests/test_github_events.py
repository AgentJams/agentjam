import hashlib
import hmac
import json
from collections.abc import Iterator
from dataclasses import dataclass
from typing import Any, overload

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
from agentjam._any_of import AnyOfConnection, AnyOfCredentials
from agentjam._connections import CredentialSource
from agentjam._errors import AgentJamError
from agentjam._events import ReportedEvent, SourceRequest
from agentjam._types import JsonObject, TriggerActivation, TriggerEvent
from agentjam._utils import resolve_value, spawn
from agentjam.github import (
    GitHubEventData,
    github_triggers,
    github_webhooks,
    read_github_event,
)
from tests.helpers import drain, launch, read_json_config, wait_until
from tests.sources import AccountSource
from tests.webhooks import FakeContext, construct_schedule, settle

SECRET = "webhook-secret"

MAX_DATA_BYTES = 64 * 1024

GITHUB_ACCOUNT = AccountSource("github", ["repo"], Account(id="1001"), "gho_token")

REPOSITORY = {
    "id": 42,
    "full_name": "acme/shop",
    "default_branch": "main",
    "url": "https://api.github.com/repos/acme/shop",
}

SENDER = {"login": "carol", "url": "https://api.github.com/users/carol"}

COMMENT_URL = "https://api.github.com/repos/acme/shop/issues/comments/99"

COMPARE_URL = "https://api.github.com/repos/acme/shop/compare/a1...b2"

REPOSITORY_EVENTS = [
    "commit_comment",
    "create",
    "delete",
    "fork",
    "gollum",
    "issue_comment",
    "issue_dependencies",
    "issue_relates_to",
    "issues",
    "label",
    "merge_group",
    "milestone",
    "public",
    "pull_request",
    "pull_request_review",
    "pull_request_review_comment",
    "pull_request_review_thread",
    "push",
    "release",
    "repository",
    "repository_dispatch",
    "star",
    "sub_issues",
    "watch",
    "workflow_dispatch",
    "workflow_job",
    "workflow_run",
]

POLLED_TRIGGERS = ["pull_request_opened", "pull_request_merged", "issue_assigned"]


def construct_issue(**overrides: Any) -> JsonObject:
    return {
        "number": 12,
        "title": "Checkout fails",
        "url": "https://api.github.com/repos/acme/shop/issues/12",
        "body": "It fails",
        **overrides,
    }


def construct_comment(**overrides: Any) -> JsonObject:
    return {"id": 99, "url": COMMENT_URL, "body": "Same here", **overrides}


def construct_commit(index: int) -> JsonObject:
    return {
        "id": f"sha-{index}",
        "message": f"Change {index} " * 20,
        "url": f"https://github.com/acme/shop/commit/sha-{index}",
    }


def construct_comment_payload(**overrides: Any) -> JsonObject:
    return {
        "action": "created",
        "issue": construct_issue(),
        "comment": construct_comment(),
        "repository": REPOSITORY,
        "sender": SENDER,
        **overrides,
    }


def construct_oversized_edit() -> JsonObject:
    """A comment edit whose comment and old body together are far over the limit, while each other field is small."""
    return construct_comment_payload(
        action="edited",
        comment=construct_comment(body="x" * 90_000),
        changes={"body": {"from": "z" * 80_000}},
    )


def construct_oversized_push() -> JsonObject:
    return {
        "ref": "refs/heads/main",
        "before": "a1",
        "after": "b2",
        "commits": [construct_commit(index) for index in range(400)],
        "head_commit": construct_commit(399),
        "repository": REPOSITORY,
        "sender": SENDER,
    }


def compute_bytes(value: object) -> int:
    return len(json.dumps(value, separators=(",", ":")).encode())


def sign_delivery(
    event: str, payload: JsonObject, delivery: str | None = "d1"
) -> SourceRequest:
    """Signs a delivery of `event` as GitHub would."""
    body = json.dumps(payload)
    digest = hmac.new(SECRET.encode(), body.encode(), hashlib.sha256).hexdigest()
    headers = {"x-github-event": event, "x-hub-signature-256": f"sha256={digest}"}
    if delivery is not None:
        headers["x-github-delivery"] = delivery

    return SourceRequest(headers=headers, body=body)


async def read_events(
    event: str, payload: JsonObject, delivery: str | None = "d1"
) -> list[ReportedEvent]:
    """The webhook events GitHub delivered, leaving out the pull request triggers' own events."""
    received = await github_webhooks(secret=SECRET).receive(
        sign_delivery(event, payload, delivery)
    )

    return [
        each
        for each in received.events
        if isinstance(each, ReportedEvent)
        and each.event.id.startswith("github:delivery:")
    ]


async def read_event(event: str, payload: JsonObject) -> TriggerEvent:
    [reported] = await read_events(event, payload)

    return reported.event


class FakeGitHub:
    """GitHub's API, knowing the acme/shop repository, the acme account, comment 99 and one compare."""

    def __init__(self) -> None:
        self.requests: list[httpx.Request] = []
        self.failures: list[httpx.Response] = []
        self.rest_comment = construct_comment(body="x" * 90_000, node_id="IC_1")
        self.compared = {"commits": [{"sha": "sha-1"}, {"sha": "sha-2"}]}

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if self.failures:
            return self.failures.pop(0)

        match request.url.path:
            case "/repos/acme/shop":
                return httpx.Response(200, json=REPOSITORY)

            case "/users/acme":
                return httpx.Response(200, json={"id": 7, "login": "acme"})

            case "/repos/acme/shop/issues/comments/99":
                return httpx.Response(200, json=self.rest_comment)

            case "/repos/acme/shop/compare/a1...b2":
                return httpx.Response(200, json=self.compared)

            case _:
                return httpx.Response(404, text="Not Found")


@pytest.fixture
def github() -> Iterator[FakeGitHub]:
    fake = FakeGitHub()

    with respx.mock(assert_all_called=False) as router:
        router.route(host="api.github.com").mock(side_effect=fake.handle)
        yield fake


@dataclass(frozen=True)
class FakeTask:
    """A run of a schedule on `event`, whose account's token is `gho_token`."""

    event: TriggerEvent | None

    @overload
    async def credentials(  # type: ignore[overload-overlap]
        self, connection: AnyOfConnection
    ) -> AnyOfCredentials: ...

    @overload
    async def credentials(
        self, connection: CredentialSource, name: str | None = None
    ) -> str: ...

    async def credentials(
        self, connection: CredentialSource, name: str | None = None
    ) -> str | AnyOfCredentials:
        return "gho_token"


async def activate(name: str, config: JsonObject) -> TriggerActivation:
    trigger = github_triggers(GITHUB_ACCOUNT)[name]
    activation = await resolve_value(
        trigger.on_schedule_active(construct_schedule(config), FakeContext())
    )
    assert activation is not None

    return activation


def test_offers_a_trigger_for_each_of_githubs_webhook_events_named_after_it() -> None:
    names = [
        name for name in github_triggers(GITHUB_ACCOUNT) if name not in POLLED_TRIGGERS
    ]

    assert sorted(names) == sorted(
        [*REPOSITORY_EVENTS, "installation_target", "meta", "security_advisory"]
    )


def test_describes_each_events_actions_in_its_config() -> None:
    triggers = github_triggers(GITHUB_ACCOUNT)

    comment = read_json_config(triggers["issue_comment"])
    assert comment["required"] == ["repository"]
    assert comment["properties"]["repository"]["type"] == "string"
    assert comment["properties"]["actions"] == {
        "type": "array",
        "items": {
            "type": "string",
            "enum": ["created", "deleted", "edited", "pinned", "unpinned"],
        },
        "minItems": 1,
        "maxItems": 20,
        "uniqueItems": True,
        "description": "The actions to run on. Leave it out to run on every action",
    }
    assert "actions" not in read_json_config(triggers["push"])["properties"]
    assert read_json_config(triggers["repository_dispatch"])["properties"]["actions"][
        "items"
    ] == {
        "type": "string",
        "minLength": 1,
        "maxLength": 100,
    }
    assert read_json_config(triggers["installation_target"])["required"] == ["account"]
    assert "required" not in read_json_config(triggers["security_advisory"])


@pytest.mark.parametrize(
    ("config", "event_keys"),
    [
        ({}, ["github:42:issue_comment"]),
        (
            {"actions": ["created", "edited"]},
            ["github:42:issue_comment.created", "github:42:issue_comment.edited"],
        ),
    ],
)
async def test_subscribes_an_issue_comment_schedule_to_its_keys(
    github: FakeGitHub, config: JsonObject, event_keys: list[str]
) -> None:
    activation = await activate("issue_comment", {"repository": "acme/shop", **config})

    assert activation == TriggerActivation(event_keys=event_keys)
    assert [request.headers["authorization"] for request in github.requests] == [
        "Bearer token"
    ]


async def test_refuses_a_repository_the_schedules_account_cant_read(
    github: FakeGitHub,
) -> None:
    with pytest.raises(
        AgentJamError,
        match=r"^The schedule's GitHub account can't read acme/secret, so it can't be watched$",
    ):
        await activate("push", {"repository": "acme/secret"})


async def test_subscribes_an_account_event_to_the_account_its_config_names(
    github: FakeGitHub,
) -> None:
    activation = await activate("installation_target", {"account": "acme"})

    assert activation.event_keys == ["github:account:7:installation_target"]


async def test_refuses_an_account_github_doesnt_have(github: FakeGitHub) -> None:
    with pytest.raises(
        AgentJamError,
        match=r"^GitHub has no account named ghost, so it can't be watched$",
    ):
        await activate("installation_target", {"account": "ghost"})


async def test_subscribes_a_global_event_without_asking_github(
    github: FakeGitHub,
) -> None:
    activation = await activate("security_advisory", {"actions": ["published"]})

    assert activation.event_keys == ["github:security_advisory.published"]
    assert github.requests == []


async def test_reads_an_issue_comment_under_its_repositorys_event_and_action_keys() -> (
    None
):
    payload = construct_comment_payload()

    events = await read_events("issue_comment", payload)

    assert events == [
        ReportedEvent(
            event_keys=["github:42:issue_comment", "github:42:issue_comment.created"],
            event=TriggerEvent(
                id="github:delivery:d1",
                summary="issue_comment created in acme/shop by carol: #12 Checkout fails",
                data={
                    "event": "issue_comment",
                    "action": "created",
                    "deliveryId": "d1",
                    "repository": "acme/shop",
                    "repositoryId": 42,
                    "sender": "carol",
                    "payload": payload,
                },
            ),
        )
    ]


@pytest.mark.parametrize("event", REPOSITORY_EVENTS)
async def test_reads_each_repository_event_under_its_repositorys_keys(
    event: str,
) -> None:
    [reported] = await read_events(
        event, {"action": "created", "repository": REPOSITORY, "sender": SENDER}
    )

    assert reported.event_keys == [f"github:42:{event}", f"github:42:{event}.created"]
    assert reported.event.id == "github:delivery:d1"
    assert (reported.event.data or {})["event"] == event


async def test_reads_an_event_without_an_action_under_only_its_base_key() -> None:
    payload = {"ref": "refs/heads/main", "repository": REPOSITORY, "sender": SENDER}

    [reported] = await read_events("push", payload)

    assert reported.event_keys == ["github:42:push"]
    assert reported.event.summary == "push in acme/shop by carol: refs/heads/main"
    assert (reported.event.data or {})["action"] is None


@pytest.mark.parametrize(
    ("event", "payload", "event_keys"),
    [
        (
            "installation_target",
            {"action": "renamed", "account": {"id": 7, "login": "acme"}},
            [
                "github:account:7:installation_target",
                "github:account:7:installation_target.renamed",
            ],
        ),
        (
            "security_advisory",
            {
                "action": "published",
                "security_advisory": {"summary": "RCE in left-pad"},
            },
            ["github:security_advisory", "github:security_advisory.published"],
        ),
        (
            "meta",
            {"action": "deleted", "hook_id": 3, "hook": {"type": "App"}},
            ["github:meta", "github:meta.deleted"],
        ),
    ],
)
async def test_reads_an_unscoped_event_under_its_own_scopes_keys(
    event: str, payload: JsonObject, event_keys: list[str]
) -> None:
    [reported] = await read_events(event, payload)

    assert reported.event_keys == event_keys
    data = reported.event.data or {}
    assert (data["repository"], data["repositoryId"], data["sender"]) == (
        None,
        None,
        None,
    )


@pytest.mark.parametrize(
    ("event", "payload", "delivery"),
    [
        ("ping", {"zen": "Keep it logically awesome.", "hook_id": 3}, "d1"),
        ("check_run", construct_comment_payload(), "d1"),
        ("issue_comment", {"action": "created"}, "d1"),
        ("issue_comment", construct_comment_payload(), None),
    ],
    ids=[
        "a ping",
        "an event no trigger watches",
        "a repository event without a repository",
        "a delivery without an id",
    ],
)
async def test_reads_no_events_from_other_deliveries(
    event: str, payload: JsonObject, delivery: str | None
) -> None:
    assert await read_events(event, payload, delivery) == []


async def test_leaves_out_an_action_key_too_long_for_an_event_key() -> None:
    [reported] = await read_events(
        "repository_dispatch", {"action": "x" * 300, "repository": REPOSITORY}
    )

    assert reported.event_keys == ["github:42:repository_dispatch"]


async def test_leaves_out_an_oversized_payloads_largest_fields_with_their_api_urls() -> (
    None
):
    event = await read_event("issue_comment", construct_oversized_edit())

    data = event.data or {}
    assert data["payload"] == {
        "action": "edited",
        "issue": construct_issue(),
        "repository": REPOSITORY,
        "sender": SENDER,
    }
    assert data["omitted"] == {"comment": COMMENT_URL, "changes": None}
    assert compute_bytes(data) <= MAX_DATA_BYTES


async def test_records_an_oversized_pushs_commits_from_the_compare_api() -> None:
    event = await read_event("push", construct_oversized_push())

    data = event.data or {}
    assert data["omitted"] == {"commits": COMPARE_URL}
    assert "head_commit" in data["payload"]
    assert compute_bytes(data) <= MAX_DATA_BYTES


async def test_fits_a_payload_however_many_large_fields_it_has() -> None:
    fields = {
        f"field_{index}": {"url": f"https://github.com/{index}", "text": "y" * 20_000}
        for index in range(12)
    }

    event = await read_event("gollum", {**fields, "repository": REPOSITORY})

    data = event.data or {}
    assert compute_bytes(data) <= MAX_DATA_BYTES
    assert set(data["omitted"].values()) == {None}


async def test_returns_an_event_that_fit_as_is_without_asking_github(
    github: FakeGitHub,
) -> None:
    event = await read_event("issue_comment", construct_comment_payload())

    read = await read_github_event(FakeTask(event), GITHUB_ACCOUNT)

    assert read == GitHubEventData.model_validate(event.data)
    assert github.requests == []


async def test_fetches_the_omitted_fields_with_the_schedules_token(
    github: FakeGitHub,
) -> None:
    event = await read_event("issue_comment", construct_oversized_edit())

    read = await read_github_event(FakeTask(event), GITHUB_ACCOUNT)

    assert read.payload == {
        **(event.data or {})["payload"],
        "comment": github.rest_comment,
    }
    assert read.omitted == {"changes": None}
    assert [
        (str(request.url), request.headers["authorization"])
        for request in github.requests
    ] == [(COMMENT_URL, "Bearer gho_token")]


async def test_picks_a_pushs_commits_out_of_the_compare_apis_answer(
    github: FakeGitHub,
) -> None:
    event = await read_event("push", construct_oversized_push())

    read = await read_github_event(FakeTask(event), GITHUB_ACCOUNT)

    assert read.payload["commits"] == github.compared["commits"]
    assert read.omitted is None


async def test_keeps_a_field_github_no_longer_has_in_omitted(
    github: FakeGitHub,
) -> None:
    gone = "https://api.github.com/repos/acme/shop/issues/comments/100"
    event = await read_event(
        "issue_comment",
        construct_comment_payload(
            comment=construct_comment(url=gone, body="x" * 90_000)
        ),
    )

    read = await read_github_event(FakeTask(event), GITHUB_ACCOUNT)

    assert "comment" not in read.payload
    assert read.omitted == {"comment": gone}


async def test_refuses_to_send_the_token_anywhere_but_githubs_api(
    github: FakeGitHub,
) -> None:
    data = GitHubEventData(
        event="issues",
        action="opened",
        delivery_id="d1",
        repository="acme/shop",
        repository_id=42,
        sender="carol",
        payload={},
        omitted={"issue": "https://evil.example/repos/acme/shop/issues/12"},
    )
    event = TriggerEvent(id="github:delivery:d1", summary="Issue", data=data.to_wire())

    with pytest.raises(
        AgentJamError,
        match=r"^Refusing to send a GitHub token to https://evil.example/repos/acme/shop/issues/12$",
    ):
        await read_github_event(FakeTask(event), GITHUB_ACCOUNT)

    assert github.requests == []


async def test_reports_githubs_failure_to_answer(github: FakeGitHub) -> None:
    event = await read_event("issue_comment", construct_oversized_edit())
    github.failures.append(httpx.Response(401, text="Bad credentials"))

    with pytest.raises(
        AgentJamError,
        match=rf"^GitHub answered 401 for {COMMENT_URL}: Bad credentials$",
    ):
        await read_github_event(FakeTask(event), GITHUB_ACCOUNT)


@pytest.mark.parametrize(
    "event",
    [None, TriggerEvent(id="github:42#7", summary="PR", data={"number": 7})],
    ids=["no event", "another trigger's event"],
)
async def test_throws_for_a_task_without_a_github_event(
    event: TriggerEvent | None,
) -> None:
    with pytest.raises(
        AgentJamError, match=r"^The task's event isn't a GitHub webhook event$"
    ):
        await read_github_event(FakeTask(event), GITHUB_ACCOUNT)


async def test_runs_an_issue_comment_schedule_once_per_delivery_even_when_github_redelivers_it(
    github: FakeGitHub,
) -> None:
    relay = MemoryRelay()
    payloads: list[JsonObject] = []
    triggers = github_triggers(GITHUB_ACCOUNT)

    async def answer(task: IncomingTask, agent: Agent) -> str:
        payloads.append((await read_github_event(task, GITHUB_ACCOUNT)).payload)

        return "Answered"

    triage = Skill(
        name="triage",
        description="Answers issue comments",
        triggers={"issue_comment": triggers["issue_comment"]},
        connections=[GITHUB_ACCOUNT],
    )
    triager = await launch("triager", network=relay, skills=[triage], on_task=answer)
    alice = await launch("alice", network=relay)
    schedule = await alice.schedule(
        "triager",
        "Answer each comment",
        skill="triage",
        trigger=TriggerChoice(
            name="issue_comment",
            config={"repository": "acme/shop", "actions": ["created"]},
        ),
    )

    runs: list[OutgoingTask] = []
    spawn(drain(schedule.runs(), runs))
    await settle()
    webhooks = github_webhooks(secret=SECRET)
    created = sign_delivery("issue_comment", construct_comment_payload())
    edited = sign_delivery(
        "issue_comment", construct_comment_payload(action="edited"), "d2"
    )

    await triager.receive_events(webhooks, created)
    await triager.receive_events(webhooks, created)
    await triager.receive_events(webhooks, edited)
    await wait_until(lambda: len(payloads) == 1)
    await settle()

    assert [run.event.id for run in runs if run.event] == ["github:delivery:d1"]
    assert payloads == [construct_comment_payload()]
