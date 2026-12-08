from collections.abc import AsyncIterator, Iterator
from datetime import datetime, timedelta

import httpx
import pytest
import respx

from agentjam import (
    Account,
    Agent,
    ConnectOptions,
    IncomingTask,
    OutgoingTask,
    Skill,
    TriggerChoice,
    connect,
)
from agentjam._errors import AgentJamError
from agentjam._types import (
    JsonObject,
    TriggerEvent,
)
from agentjam._utils import spawn
from agentjam._watermarks import MemoryWatermarkStore
from agentjam.sentry import sentry_triggers
from tests.helpers import assert_events_parsed, drain, launch
from tests.scripted_relay import ScriptedRelay
from tests.sources import AccountSource
from tests.webhooks import (
    START,
    Activations,
    FakeContext,
    PollClock,
    compute_minutes_in,
    settle,
    travel_polls,
)

SENTRY_CONFIG = {"region": "us", "organization": "acme", "project": "shop"}

SENTRY_ACCOUNT = AccountSource(
    "sentry",
    ["event:read", "project:read", "org:read"],
    Account(id="acme"),
    "sntrys_token",
)


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> Iterator[PollClock]:
    with travel_polls(monkeypatch) as poll_clock:
        yield poll_clock


@pytest.fixture
async def activations(clock: PollClock) -> AsyncIterator[Activations]:
    started = Activations(clock)
    yield started
    await started.stop_all()


def construct_sentry_issue(id: int, first_seen_minutes: float) -> JsonObject:
    return {
        "id": str(id),
        "shortId": f"SHOP-{id}",
        "title": f"TypeError: cart is undefined ({id})",
        "culprit": "checkout/submit",
        "permalink": f"https://acme.sentry.io/issues/{id}/",
        "level": "error",
        "firstSeen": compute_minutes_in(first_seen_minutes),
        "count": "3",
    }


class FakeSentry:
    """Sentry's issues API for acme's shop project, answering the issues first seen after the query's time."""

    def __init__(self) -> None:
        self.issues: list[JsonObject] = []
        self.failures: list[httpx.Response] = []
        self.requests: list[httpx.Request] = []

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if self.failures:
            return self.failures.pop(0)

        if request.url.path != "/api/0/projects/acme/shop/issues/":
            return httpx.Response(404, text="Not Found")

        after = datetime.fromisoformat(
            request.url.params["query"].split("firstSeen:>")[1]
        )
        listed = [
            issue
            for issue in self.issues
            if datetime.fromisoformat(issue["firstSeen"]) > after
        ]

        return httpx.Response(200, json=listed)

    def list_queried_times(self) -> list[str]:
        return [
            request.url.params["query"].removeprefix("is:unresolved firstSeen:>")
            for request in self.requests
        ]


@pytest.fixture
def sentry() -> Iterator[FakeSentry]:
    fake = FakeSentry()

    with respx.mock() as router:
        router.route(url__regex=r"https://(us|de)\.sentry\.io/.*").mock(
            side_effect=fake.handle
        )
        yield fake


async def test_fires_unresolved_issues_first_seen_since_the_schedule_started_oldest_first(
    sentry: FakeSentry, activations: Activations, clock: PollClock
) -> None:
    trigger = sentry_triggers(SENTRY_ACCOUNT)["error_reported"]
    context = FakeContext()
    sentry.issues.append(construct_sentry_issue(1, -10))
    activation = await activations.activate(trigger, SENTRY_CONFIG, context)

    sentry.issues.extend(
        [construct_sentry_issue(3, 0.5), construct_sentry_issue(2, 0.2)]
    )
    await clock.advance(1)

    assert activation.event_keys is None
    assert (
        sentry.requests[-1].url.params["sort"],
        sentry.requests[-1].url.params["limit"],
    ) == (
        "new",
        "100",
    )
    assert context.fired[0] == TriggerEvent(
        id="sentry:us:acme:2",
        summary="New Sentry error SHOP-2: TypeError: cart is undefined (2)",
        data={
            "region": "us",
            "organization": "acme",
            "project": "shop",
            "issueId": "2",
            "shortId": "SHOP-2",
            "title": "TypeError: cart is undefined (2)",
            "culprit": "checkout/submit",
            "level": "error",
            "url": "https://acme.sentry.io/issues/2/",
            "firstSeen": compute_minutes_in(0.2),
        },
    )
    assert [event.id for event in context.fired] == [
        "sentry:us:acme:2",
        "sentry:us:acme:3",
    ]
    assert_events_parsed(trigger, context.fired)


async def test_looks_back_two_minutes_before_the_last_check_never_before_the_start(
    sentry: FakeSentry, activations: Activations, clock: PollClock
) -> None:
    await activations.activate(
        sentry_triggers(SENTRY_ACCOUNT)["error_reported"], SENTRY_CONFIG, FakeContext()
    )

    await clock.advance(5)

    assert sentry.list_queried_times() == [
        compute_minutes_in(minutes) for minutes in [0, 0, 0, 0, 1, 2]
    ]


async def test_fires_an_issue_the_look_back_sees_again_with_the_same_id(
    sentry: FakeSentry, activations: Activations, clock: PollClock
) -> None:
    context = FakeContext()
    await activations.activate(
        sentry_triggers(SENTRY_ACCOUNT)["error_reported"], SENTRY_CONFIG, context
    )

    sentry.issues.append(construct_sentry_issue(2, 0.5))
    await clock.advance(2)

    assert [event.id for event in context.fired] == [
        "sentry:us:acme:2",
        "sentry:us:acme:2",
    ]


async def test_asks_the_organizations_region_defaulting_to_us(
    sentry: FakeSentry, activations: Activations
) -> None:
    trigger = sentry_triggers(SENTRY_ACCOUNT)["error_reported"]

    await activations.activate(
        trigger, {**SENTRY_CONFIG, "region": "de"}, FakeContext()
    )
    await activations.activate(
        trigger, {"organization": "acme", "project": "shop"}, FakeContext()
    )

    assert [request.url.host for request in sentry.requests] == [
        "de.sentry.io",
        "us.sentry.io",
    ]


async def test_resumes_from_the_watermark_of_the_session_that_last_watched_the_schedule(
    sentry: FakeSentry, activations: Activations, clock: PollClock
) -> None:
    watermarks = MemoryWatermarkStore()
    context = FakeContext()
    trigger = sentry_triggers(SENTRY_ACCOUNT, watermarks=watermarks)["error_reported"]
    first = await activations.activate(trigger, SENTRY_CONFIG, FakeContext())
    await clock.advance(3)
    await activations.stop(first, "handover")

    sentry.issues.append(construct_sentry_issue(2, 6))
    clock.set_time(START + timedelta(minutes=10))
    await activations.activate(trigger, SENTRY_CONFIG, context)

    assert sentry.list_queried_times()[-1] == compute_minutes_in(1)
    assert [event.id for event in context.fired] == ["sentry:us:acme:2"]
    assert await watermarks.get("alice/s1") == {
        "since": compute_minutes_in(0),
        "checkedAt": compute_minutes_in(10),
    }


async def test_reports_a_failed_sentry_poll_and_keeps_the_watermark(
    sentry: FakeSentry, activations: Activations
) -> None:
    errors: list[Exception] = []
    watermarks = MemoryWatermarkStore()
    sentry.failures.append(httpx.Response(401, text="Invalid token"))
    trigger = sentry_triggers(
        SENTRY_ACCOUNT, on_error=errors.append, watermarks=watermarks
    )["error_reported"]

    await activations.activate(trigger, SENTRY_CONFIG, FakeContext())

    [failure] = errors
    assert isinstance(failure, AgentJamError)
    assert str(failure).startswith(
        "Couldn't check acme/shop for new Sentry errors: Sentry answered 401"
    )
    assert isinstance(failure.__cause__, AgentJamError)
    assert await watermarks.get("alice/s1") == {
        "since": compute_minutes_in(0),
        "checkedAt": compute_minutes_in(0),
    }


async def test_runs_a_schedule_once_per_new_issue_across_sessions_that_take_it_over(
    sentry: FakeSentry, clock: PollClock
) -> None:
    relay = ScriptedRelay()
    executed: list[IncomingTask] = []
    fix = Skill(
        name="fix",
        description="Fixes errors",
        triggers=sentry_triggers(SENTRY_ACCOUNT, watermarks=MemoryWatermarkStore()),
        connections=[SENTRY_ACCOUNT],
    )

    def perform(task: IncomingTask, agent: Agent) -> str:
        executed.append(task)

        return "Fixed"

    options = ConnectOptions(skills=[fix], on_task=perform)

    first = await launch("fixer", network=relay, **options)
    alice = await launch("alice", network=relay)
    schedule = await alice.schedule(
        "fixer",
        "Fix each new error",
        skill="fix",
        trigger=TriggerChoice(name="error_reported", config=SENTRY_CONFIG),
    )
    runs: list[OutgoingTask] = []
    spawn(drain(schedule.runs(), runs))
    await settle()

    sentry.issues.append(construct_sentry_issue(1, 0.5))
    await clock.advance(1)
    second = await connect("fixer", network=relay, **options)
    await first.close()
    relay.hand_over_watch("alice", schedule.id, to=0)
    sentry.issues.append(construct_sentry_issue(2, 1.5))
    await clock.advance(2)

    assert [run.event.id for run in runs if run.event] == [
        "sentry:us:acme:1",
        "sentry:us:acme:2",
    ]
    assert [task.event.data.short_id for task in executed if task.event] == [
        "SHOP-1",
        "SHOP-2",
    ]

    await second.close()
