import asyncio
import hashlib
import hmac
import json
from collections.abc import AsyncIterator, Iterator
from datetime import timedelta
from typing import Any

import httpx
import pytest
import respx

from agentjam import (
    Account,
    Agent,
    ConnectOptions,
    IncomingTask,
    MemoryRelay,
    OutgoingTask,
    Relay,
    Schedule,
    Skill,
    Trigger,
    TriggerChoice,
    connect,
)
from agentjam._errors import AgentJamError
from agentjam._events import (
    ReportedEvent,
    SourceDelivery,
    SourceRequest,
    SourceResponse,
)
from agentjam._types import (
    JsonObject,
    TriggerEvent,
)
from agentjam._utils import resolve_value, spawn
from agentjam._watermarks import MemoryWatermarkStore
from agentjam.github import github_triggers, github_webhooks
from tests.helpers import assert_events_parsed, drain, launch
from tests.scripted_relay import ScriptedRelay
from tests.sources import AccountSource
from tests.webhooks import (
    START,
    Activations,
    FakeContext,
    PollClock,
    compute_minutes_in,
    construct_schedule,
    settle,
    travel_polls,
)

WEBHOOK_SECRET = "webhook-secret"

GITHUB_ACCOUNT = AccountSource("github", ["repo"], Account(id="1001"), "gho_token")

REPOSITORY = {"id": 42, "full_name": "acme/shop", "default_branch": "main"}


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> Iterator[PollClock]:
    with travel_polls(monkeypatch) as poll_clock:
        yield poll_clock


@pytest.fixture
async def activations(clock: PollClock) -> AsyncIterator[Activations]:
    started = Activations(clock)
    yield started
    await started.stop_all()


def construct_pull_request(
    number: int, created_minutes: float, **overrides: Any
) -> JsonObject:
    return {
        "number": number,
        "title": f"Change {number}",
        "html_url": f"https://github.com/acme/shop/pull/{number}",
        "draft": False,
        "user": {"login": "carol"},
        "created_at": compute_minutes_in(created_minutes),
        "merged_at": None,
        "merge_commit_sha": None,
        "head": {"ref": f"change-{number}", "sha": f"sha-{number}", "repo": {"id": 42}},
        "base": {"ref": "main"},
        **overrides,
    }


def construct_merged_pull_request(number: int, merged_minutes: float) -> JsonObject:
    return construct_pull_request(
        number,
        -60,
        merged_at=compute_minutes_in(merged_minutes),
        merge_commit_sha=f"merge-{number}",
    )


def construct_issue_event(
    id: int, created_minutes: float, **overrides: Any
) -> JsonObject:
    return {
        "id": id,
        "event": "assigned",
        "created_at": compute_minutes_in(created_minutes),
        "issue": {
            "number": 12,
            "title": "Checkout fails",
            "html_url": "https://github.com/acme/shop/issues/12",
        },
        "assignee": {"login": "Factory-Bot"},
        **overrides,
    }


def construct_delivery(action: str, pull_request: JsonObject) -> JsonObject:
    return {"action": action, "repository": REPOSITORY, "pull_request": pull_request}


def sign_github(
    payload: JsonObject, event: str = "pull_request", secret: str = WEBHOOK_SECRET
) -> SourceRequest:
    body = json.dumps(payload)
    digest = hmac.new(secret.encode(), body.encode(), hashlib.sha256).hexdigest()
    headers = {
        "x-github-event": event,
        "x-github-delivery": "d1",
        "x-hub-signature-256": f"sha256={digest}",
    }

    return SourceRequest(headers=headers, body=body)


async def receive_github(request: SourceRequest) -> SourceDelivery:
    """GitHub's delivery, leaving out the events the webhook event triggers run on."""
    delivery = await github_webhooks(secret=WEBHOOK_SECRET).receive(request)
    events = [
        event
        for event in delivery.events
        if not (
            isinstance(event, ReportedEvent)
            and event.event.id.startswith("github:delivery:")
        )
    ]

    return SourceDelivery(response=delivery.response, events=events)


def compute_etag(body: object) -> str:
    return f'"{hashlib.sha1(json.dumps(body).encode()).hexdigest()}"'


class FakeGitHub:
    """GitHub's API for acme/shop, paging its issue events and answering 304 to a matching ETag."""

    def __init__(self) -> None:
        self.open: list[JsonObject] = []
        self.closed: list[JsonObject] = []
        self.issue_events: list[JsonObject] = []
        self.failures: list[httpx.Response] = []
        self.requests: list[tuple[httpx.Request, int]] = []

    def handle(self, request: httpx.Request) -> httpx.Response:
        response = self._route(request)
        self.requests.append((request, response.status_code))

        return response

    def list_requests(self, path: str) -> list[httpx.Request]:
        return [request for request, _ in self.requests if request.url.path == path]

    def list_statuses(self, path: str) -> list[int]:
        return [status for request, status in self.requests if request.url.path == path]

    def _route(self, request: httpx.Request) -> httpx.Response:
        params = request.url.params

        match request.url.path:
            case "/repos/acme/shop":
                return httpx.Response(200, json=REPOSITORY)

            case "/repos/acme/shop/pulls" if self.failures:
                return self.failures.pop(0)

            case "/repos/acme/shop/pulls":
                listed = self.open if params["state"] == "open" else self.closed

                return self._answer(listed, request)

            case "/repos/acme/shop/issues/events":
                page, size = int(params["page"]), int(params["per_page"])
                newest = sorted(self.issue_events, key=lambda event: -event["id"])

                return self._answer(newest[(page - 1) * size : page * size], request)

            case _:
                return httpx.Response(404, text="Not Found")

    def _answer(self, body: list[JsonObject], request: httpx.Request) -> httpx.Response:
        etag = compute_etag(body)
        if request.headers.get("if-none-match") == etag:
            return httpx.Response(304)

        return httpx.Response(200, json=body, headers={"etag": etag})


@pytest.fixture
def github() -> Iterator[FakeGitHub]:
    fake = FakeGitHub()

    with respx.mock() as router:
        router.route(host="api.github.com").mock(side_effect=fake.handle)
        yield fake


@pytest.mark.parametrize(
    "request_",
    [
        sign_github(
            construct_delivery("opened", construct_pull_request(7, 1)), secret="x"
        ),
        SourceRequest(headers={"x-github-event": "pull_request"}, body="{}"),
    ],
    ids=["a wrong signature", "no signature"],
)
async def test_refuses_an_unverified_github_delivery(request_: SourceRequest) -> None:
    assert await receive_github(request_) == SourceDelivery(
        response=SourceResponse(status=401, body="Invalid GitHub signature")
    )


async def test_reads_an_opened_pull_request_under_its_repositorys_key() -> None:
    opened = construct_delivery("opened", construct_pull_request(7, 1))

    delivery = await receive_github(sign_github(opened))

    assert delivery == SourceDelivery(
        response=SourceResponse(status=200),
        events=[
            ReportedEvent(
                event_keys=["github:42:pull_request_opened"],
                event=TriggerEvent(
                    id="github:42#7",
                    summary="Pull request #7 opened in acme/shop: Change 7",
                    data={
                        "repository": "acme/shop",
                        "repositoryId": 42,
                        "number": 7,
                        "title": "Change 7",
                        "url": "https://github.com/acme/shop/pull/7",
                        "author": "carol",
                        "draft": False,
                        "fork": False,
                        "baseBranch": "main",
                        "headBranch": "change-7",
                        "headSha": "sha-7",
                    },
                ),
            )
        ],
    )


async def test_reads_an_opened_draft_under_the_draft_key_and_the_same_id_once_ready() -> (
    None
):
    draft = construct_pull_request(7, 1, draft=True)

    [opened] = (
        await receive_github(sign_github(construct_delivery("opened", draft)))
    ).events
    ready_delivery = construct_delivery("ready_for_review", {**draft, "draft": False})
    [ready] = (await receive_github(sign_github(ready_delivery))).events

    assert isinstance(opened, ReportedEvent)
    assert isinstance(ready, ReportedEvent)
    assert (opened.event_keys, opened.event.id) == (
        ["github:42:draft_pull_request_opened"],
        "github:42#7",
    )
    assert (ready.event_keys, ready.event.id) == (
        ["github:42:pull_request_opened"],
        "github:42#7",
    )


@pytest.mark.parametrize(
    "head",
    [
        {"ref": "patch", "sha": "sha-7", "repo": {"id": 99}},
        {"ref": "patch", "sha": "sha-7", "repo": None},
    ],
    ids=["a fork", "a deleted fork"],
)
async def test_reads_a_pull_request_from_a_fork_under_the_fork_key(
    head: JsonObject,
) -> None:
    pull_request = construct_pull_request(7, 1, head=head)

    [reported] = (
        await receive_github(sign_github(construct_delivery("opened", pull_request)))
    ).events

    assert isinstance(reported, ReportedEvent)
    assert reported.event_keys == ["github:42:fork_pull_request_opened"]
    assert_events_parsed(
        github_triggers(GITHUB_ACCOUNT)["pull_request_opened"], [reported]
    )


async def test_reads_a_merged_pull_request_under_its_base_branchs_key() -> None:
    merged = construct_pull_request(
        7, 1, merged_at=compute_minutes_in(5), merge_commit_sha="merge-7"
    )

    [reported] = (
        await receive_github(sign_github(construct_delivery("closed", merged)))
    ).events

    assert isinstance(reported, ReportedEvent)
    assert reported.event_keys == ["github:42:pull_request_merged:main"]
    assert reported.event.id == "github:42#7:merged"
    assert (
        reported.event.summary
        == "Pull request #7 merged into main in acme/shop: Change 7"
    )
    assert reported.event.data is not None
    assert reported.event.data["mergedAt"] == compute_minutes_in(5)
    assert reported.event.data["mergeCommitSha"] == "merge-7"


async def test_reads_a_pull_requests_webhook_event_alongside_its_triggers_event() -> (
    None
):
    opened = construct_delivery("opened", construct_pull_request(7, 1))

    delivery = await github_webhooks(secret=WEBHOOK_SECRET).receive(sign_github(opened))

    assert [
        event.event_keys
        for event in delivery.events
        if isinstance(event, ReportedEvent)
    ] == [
        ["github:42:pull_request_opened"],
        ["github:42:pull_request", "github:42:pull_request.opened"],
    ]


async def test_reads_no_events_from_a_delivery_without_a_pull_request() -> None:
    assert await receive_github(sign_github({"action": "opened"})) == SourceDelivery(
        response=SourceResponse(status=200)
    )


@pytest.mark.parametrize(
    ("event", "action", "overrides"),
    [
        ("pull_request", "closed", {}),
        ("pull_request", "ready_for_review", {"draft": True}),
        ("pull_request", "edited", {}),
        ("issues", "opened", {}),
        (
            "pull_request",
            "closed",
            {"merged_at": compute_minutes_in(5), "base": {"ref": "b" * 230}},
        ),
    ],
    ids=[
        "a closed pull request that wasn't merged",
        "a draft marked ready that's still a draft",
        "another action",
        "another event",
        "a merge into a branch too long for an event key",
    ],
)
async def test_reads_no_events_from_other_github_deliveries(
    event: str, action: str, overrides: JsonObject
) -> None:
    delivery = construct_delivery(action, construct_pull_request(7, 1, **overrides))

    assert await receive_github(sign_github(delivery, event)) == SourceDelivery(
        response=SourceResponse(status=200)
    )


@pytest.mark.parametrize(
    ("config", "event_keys"),
    [
        ({}, ["github:42:pull_request_opened"]),
        (
            {"includeDrafts": True},
            ["github:42:pull_request_opened", "github:42:draft_pull_request_opened"],
        ),
        (
            {"includeDrafts": True, "includeForks": True},
            [
                "github:42:pull_request_opened",
                "github:42:draft_pull_request_opened",
                "github:42:fork_pull_request_opened",
                "github:42:fork_draft_pull_request_opened",
            ],
        ),
    ],
)
async def test_subscribes_an_opened_schedule_to_its_keys(
    github: FakeGitHub,
    activations: Activations,
    config: JsonObject,
    event_keys: list[str],
) -> None:
    trigger = github_triggers(GITHUB_ACCOUNT)["pull_request_opened"]

    activation = await activations.activate(
        trigger, {"repository": "acme/shop", **config}, FakeContext()
    )

    assert activation.event_keys == event_keys


async def test_fires_pull_requests_opened_since_the_schedule_started_oldest_first(
    github: FakeGitHub, activations: Activations, clock: PollClock
) -> None:
    context = FakeContext()
    github.open.append(construct_pull_request(1, -5))
    trigger = github_triggers(GITHUB_ACCOUNT)["pull_request_opened"]
    await activations.activate(trigger, {"repository": "acme/shop"}, context)

    github.open[:0] = [
        construct_pull_request(5, 1, head={"ref": "x", "sha": "s", "repo": {"id": 9}}),
        construct_pull_request(4, 1, draft=True),
        construct_pull_request(3, 1),
        construct_pull_request(2, 0.5),
    ]
    await clock.advance(2)

    assert [event.id for event in context.fired] == ["github:42#2", "github:42#3"]


async def test_polls_fire_the_same_opened_events_a_webhook_delivers(
    github: FakeGitHub, activations: Activations, clock: PollClock
) -> None:
    context = FakeContext()
    pull_request = construct_pull_request(7, 1)
    trigger = github_triggers(GITHUB_ACCOUNT)["pull_request_opened"]
    await activations.activate(trigger, {"repository": "acme/shop"}, context)

    github.open.append(pull_request)
    await clock.advance(2)
    delivery = await receive_github(
        sign_github(construct_delivery("opened", pull_request))
    )

    assert [
        event.event for event in delivery.events if isinstance(event, ReportedEvent)
    ] == context.fired
    assert_events_parsed(trigger, context.fired)


async def test_asks_with_the_last_answers_etag_so_an_unchanged_list_fires_nothing(
    github: FakeGitHub, activations: Activations, clock: PollClock
) -> None:
    context = FakeContext()
    trigger = github_triggers(GITHUB_ACCOUNT, poll_interval_minutes=5)[
        "pull_request_opened"
    ]
    await activations.activate(trigger, {"repository": "acme/shop"}, context)

    await clock.advance(5)

    polls = github.list_requests("/repos/acme/shop/pulls")
    assert [poll.headers.get("if-none-match") for poll in polls] == [
        None,
        compute_etag([]),
    ]
    assert github.list_statuses("/repos/acme/shop/pulls") == [200, 304]
    assert context.fired == []


async def test_refuses_a_repository_the_schedules_account_cant_read(
    github: FakeGitHub,
) -> None:
    trigger = github_triggers(GITHUB_ACCOUNT)["pull_request_opened"]

    with pytest.raises(
        AgentJamError,
        match=r"^The schedule's GitHub account can't read acme/secret, so it can't be watched$",
    ):
        await resolve_value(
            trigger.on_schedule_active(
                construct_schedule({"repository": "acme/secret"}), FakeContext()
            )
        )


async def test_reports_a_failed_poll_and_tries_again_at_the_next_interval(
    github: FakeGitHub, activations: Activations, clock: PollClock
) -> None:
    errors: list[Exception] = []
    context = FakeContext()
    github.failures.append(httpx.Response(401, text="Bad credentials"))
    trigger = github_triggers(GITHUB_ACCOUNT, on_error=errors.append)[
        "pull_request_opened"
    ]
    config = {"repository": "acme/shop", "pollIntervalMinutes": 1}
    await activations.activate(trigger, config, context)

    github.open.append(construct_pull_request(7, 0.5))
    await clock.advance(1)

    [failure] = errors
    assert isinstance(failure, AgentJamError)
    assert str(failure) == (
        "Couldn't check acme/shop for opened pull requests: GitHub answered 401 for "
        "/repos/acme/shop/pulls?state=open&sort=created&direction=desc&per_page=50: Bad credentials"
    )
    assert [event.id for event in context.fired] == ["github:42#7"]


async def test_subscribes_to_merges_into_the_default_branch_or_the_configured_one(
    github: FakeGitHub, activations: Activations
) -> None:
    trigger = github_triggers(GITHUB_ACCOUNT)["pull_request_merged"]

    by_default = await activations.activate(
        trigger, {"repository": "acme/shop"}, FakeContext()
    )
    released = await activations.activate(
        trigger, {"repository": "acme/shop", "branch": "release"}, FakeContext()
    )

    assert [by_default.event_keys, released.event_keys] == [
        ["github:42:pull_request_merged:main"],
        ["github:42:pull_request_merged:release"],
    ]
    polls = github.list_requests("/repos/acme/shop/pulls")
    assert [poll.url.params["base"] for poll in polls] == ["main", "release"]


async def test_fires_pull_requests_merged_since_the_schedule_started_in_merge_order(
    github: FakeGitHub, activations: Activations, clock: PollClock
) -> None:
    context = FakeContext()
    github.closed.extend(
        [construct_merged_pull_request(1, -1), construct_pull_request(2, -30)]
    )
    trigger = github_triggers(GITHUB_ACCOUNT)["pull_request_merged"]
    await activations.activate(trigger, {"repository": "acme/shop"}, context)

    github.closed[:0] = [
        construct_merged_pull_request(4, 1.5),
        construct_merged_pull_request(3, 1),
    ]
    await clock.advance(2)

    assert [event.id for event in context.fired] == [
        "github:42#3:merged",
        "github:42#4:merged",
    ]


async def test_polls_fire_the_same_merged_events_a_webhook_delivers(
    github: FakeGitHub, activations: Activations, clock: PollClock
) -> None:
    context = FakeContext()
    trigger = github_triggers(GITHUB_ACCOUNT)["pull_request_merged"]
    await activations.activate(trigger, {"repository": "acme/shop"}, context)

    github.closed.append(construct_merged_pull_request(7, 1))
    await clock.advance(2)
    delivery = await receive_github(
        sign_github(construct_delivery("closed", construct_merged_pull_request(7, 1)))
    )

    assert [
        event.event for event in delivery.events if isinstance(event, ReportedEvent)
    ] == context.fired
    assert_events_parsed(trigger, context.fired)


ASSIGNED = {"repository": "acme/shop", "assignee": "factory-bot"}


async def test_fires_assignments_and_labels_made_since_the_schedule_started_leaving_out_pull_requests(
    github: FakeGitHub, activations: Activations, clock: PollClock
) -> None:
    context = FakeContext()
    github.issue_events.append(construct_issue_event(1, -1))
    trigger = github_triggers(GITHUB_ACCOUNT)["issue_assigned"]
    activation = await activations.activate(
        trigger, {**ASSIGNED, "label": "Factory"}, context
    )

    github.issue_events.extend(
        [
            construct_issue_event(2, 0.2),
            construct_issue_event(3, 0.4, assignee={"login": "someone"}),
            construct_issue_event(4, 0.6, event="labeled", label={"name": "factory"}),
            construct_issue_event(
                5,
                0.8,
                issue={"number": 13, "title": "PR", "html_url": "", "pull_request": {}},
            ),
            construct_issue_event(6, 0.9, event="closed"),
        ]
    )
    await clock.advance(2)

    assert activation.event_keys is None
    assert context.fired[0] == TriggerEvent(
        id="github:42#12@2",
        summary="Issue #12 in acme/shop assigned to Factory-Bot: Checkout fails",
        data={
            "repository": "acme/shop",
            "repositoryId": 42,
            "number": 12,
            "title": "Checkout fails",
            "url": "https://github.com/acme/shop/issues/12",
            "action": "assigned",
            "assignee": "Factory-Bot",
        },
    )
    assert [event.id for event in context.fired] == ["github:42#12@2", "github:42#12@4"]
    assert context.fired[1].data is not None
    assert (context.fired[1].data["action"], context.fired[1].data["label"]) == (
        "labeled",
        "factory",
    )
    assert_events_parsed(trigger, context.fired)


async def test_reads_only_the_newest_page_for_a_new_schedule_then_pages_back_to_the_cursor(
    github: FakeGitHub, activations: Activations, clock: PollClock
) -> None:
    context = FakeContext()
    github.issue_events.extend(construct_issue_event(id, -1) for id in range(1, 151))
    await activations.activate(
        github_triggers(GITHUB_ACCOUNT)["issue_assigned"], ASSIGNED, context
    )

    github.issue_events.extend(construct_issue_event(id, 1) for id in range(151, 271))
    await clock.advance(2)

    pages = github.list_requests("/repos/acme/shop/issues/events")
    assert [page.url.params["page"] for page in pages] == ["1", "1", "2"]
    assert len(context.fired) == 120
    assert context.fired[0].id == "github:42#12@151"


async def test_asks_with_the_newest_pages_etag_so_no_new_events_cost_nothing(
    github: FakeGitHub, activations: Activations, clock: PollClock
) -> None:
    await activations.activate(
        github_triggers(GITHUB_ACCOUNT)["issue_assigned"], ASSIGNED, FakeContext()
    )

    await clock.advance(2)

    pages = github.list_requests("/repos/acme/shop/issues/events")
    assert [page.headers.get("if-none-match") for page in pages] == [
        None,
        compute_etag([]),
    ]


async def test_refuses_an_assigned_schedule_with_neither_an_assignee_nor_a_label() -> (
    None
):
    trigger = github_triggers(GITHUB_ACCOUNT)["issue_assigned"]

    with pytest.raises(AgentJamError, match="needs an assignee, a label or both"):
        await resolve_value(
            trigger.on_schedule_active(
                construct_schedule({"repository": "acme/shop"}), FakeContext()
            )
        )


async def test_watermarks_resume_where_the_last_activation_left_off_with_its_etag(
    github: FakeGitHub, activations: Activations, clock: PollClock
) -> None:
    watermarks = MemoryWatermarkStore()
    trigger = github_triggers(GITHUB_ACCOUNT, watermarks=watermarks)[
        "pull_request_opened"
    ]
    before, after = FakeContext(), FakeContext()
    first = await activations.activate(trigger, {"repository": "acme/shop"}, before)

    github.open.append(construct_pull_request(1, 1))
    await clock.advance(2)
    await activations.stop(first, "handover")

    github.open.insert(0, construct_pull_request(2, 3))
    clock.set_time(START + timedelta(minutes=10))
    await activations.activate(trigger, {"repository": "acme/shop"}, after)

    assert [event.id for event in before.fired] == ["github:42#1"]
    assert [event.id for event in after.fired] == ["github:42#2"]
    assert await watermarks.get("alice/s1") == {
        "since": compute_minutes_in(3),
        "etag": compute_etag(github.open),
    }


async def test_watermarks_arent_advanced_by_a_session_that_stopped_while_it_fired(
    github: FakeGitHub, activations: Activations, clock: PollClock
) -> None:
    watermarks = MemoryWatermarkStore()
    firing, released = asyncio.Event(), asyncio.Event()

    class BlockedContext(FakeContext):
        async def fire(self, event: TriggerEvent) -> None:
            firing.set()
            await released.wait()

    github.open.append(construct_pull_request(1, 1))
    clock.set_time(START - timedelta(minutes=1))
    trigger = github_triggers(GITHUB_ACCOUNT, watermarks=watermarks)[
        "pull_request_opened"
    ]
    activation = await activations.activate(
        trigger, {"repository": "acme/shop"}, BlockedContext()
    )

    await firing.wait()
    await activations.stop(activation, "ended")
    released.set()
    await settle()

    assert await watermarks.get("alice/s1") == {
        "since": compute_minutes_in(-1),
        "etag": None,
    }


def construct_reviewer(
    triggers: dict[str, Trigger], executed: list[IncomingTask]
) -> ConnectOptions:
    """Returns the options of a "reviewer" that reviews each pull request `triggers` opens, recording its runs in `executed`."""
    review = Skill(
        name="review",
        description="Reviews pull requests",
        triggers={"pull_request_opened": triggers["pull_request_opened"]},
        connections=[GITHUB_ACCOUNT],
    )

    def perform(task: IncomingTask, agent: Agent) -> str:
        executed.append(task)
        data = task.event.data if task.event else None

        return f"Reviewed {data.number if data else None}"

    return ConnectOptions(skills=[review], on_task=perform)


async def schedule_review(relay: Relay) -> tuple[Schedule, list[OutgoingTask]]:
    """Has "alice" schedule a review of each pull request opened in acme/shop, and reads its runs in the background."""
    alice = await launch("alice", network=relay)
    schedule = await alice.schedule(
        "reviewer",
        "Review each change",
        skill="review",
        trigger=TriggerChoice(
            name="pull_request_opened", config={"repository": "acme/shop"}
        ),
    )

    runs: list[OutgoingTask] = []
    spawn(drain(schedule.runs(), runs))
    await settle()

    return schedule, runs


async def test_runs_a_schedule_once_for_a_pull_request_both_the_webhook_and_the_poll_see(
    github: FakeGitHub, clock: PollClock
) -> None:
    relay = MemoryRelay()
    executed: list[IncomingTask] = []
    options = construct_reviewer(github_triggers(GITHUB_ACCOUNT), executed)
    reviewer = await launch("reviewer", network=relay, **options)
    _, runs = await schedule_review(relay)
    pull_request = construct_pull_request(7, 1)

    github.open.append(pull_request)
    response = await reviewer.receive_events(
        github_webhooks(secret=WEBHOOK_SECRET),
        sign_github(construct_delivery("opened", pull_request)),
    )
    await clock.advance(2)

    assert response == SourceResponse(status=200)
    assert len(github.list_requests("/repos/acme/shop/pulls")) == 2
    assert [run.event for run in runs] == [
        TriggerEvent(
            id="github:42#7", summary="Pull request #7 opened in acme/shop: Change 7"
        )
    ]
    assert [task.event.data.head_sha for task in executed if task.event] == ["sha-7"]


async def test_hands_a_schedules_watermark_to_the_session_that_takes_it_over(
    github: FakeGitHub, clock: PollClock
) -> None:
    relay = ScriptedRelay()
    executed: list[IncomingTask] = []
    options = construct_reviewer(
        github_triggers(GITHUB_ACCOUNT, watermarks=MemoryWatermarkStore()), executed
    )

    first = await launch("reviewer", network=relay, **options)
    schedule, runs = await schedule_review(relay)
    github.open.append(construct_pull_request(1, 1))
    await clock.advance(2)
    handed = compute_etag(github.open)

    second = await connect("reviewer", network=relay, **options)
    await first.close()
    relay.hand_over_watch("alice", schedule.id, to=0)
    await settle()
    github.open.insert(0, construct_pull_request(2, 3))
    await clock.advance(2)
    etags = [
        request.headers.get("if-none-match")
        for request in github.list_requests("/repos/acme/shop/pulls")
    ]

    assert etags == [None, compute_etag([]), handed, handed]
    assert [run.event.id for run in runs if run.event] == ["github:42#1", "github:42#2"]

    await second.close()
