import asyncio
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Protocol
from uuid import uuid4

import httpx
import pytest
import respx

from agentjam._errors import (
    AgentExistsError,
    AgentJamError,
    AgentNotFoundError,
    DispatchFailedError,
    InstanceTakenError,
    InvalidInputError,
    PaymentRequiredError,
    SkillRequiredError,
    TaskCommittedError,
    TriggerFailedError,
    UncoveredCostError,
)
from agentjam._protocol import (
    AcceptEnvelope,
    CronCadence,
    DeliveredEnvelope,
    DispatchDraft,
    ListedSchedule,
    ScheduleAmendment,
    ScheduleReport,
    ScheduleView,
    TaskRecapRef,
    TaskRef,
    TaskView,
    TriggerCadence,
    TriggerFireDraft,
    UpdateEnvelope,
    WatchedSchedule,
)
from agentjam._relay.base import (
    SecretGrant,
    SessionEvents,
    SessionOptions,
    TriggerListing,
)
from agentjam._relay.guest_store import SavedGuest, load_guest, save_guest
from agentjam._relay.payments import Payments, PaymentsConnection
from agentjam._relay.profiles import Account
from agentjam._relay.remote import AgentJamRelay, RemoteConnection, Timing
from agentjam._types import (
    AgentCard,
    AgentQuery,
    AgentRating,
    Dispute,
    HistoryPage,
    HistoryQuery,
    PastTask,
    ProfileUpdate,
    ReviewDraft,
    ReviewPage,
    ReviewQuery,
    ScheduleFollowUp,
    SkillCard,
    StoredAgent,
    TaskPage,
    TaskQuery,
    TaskSummary,
    TriggerSchedule,
)
from tests.gateway import FakeGateway
from tests.transport import FakeTransport, JsonObject

KEYS = {"alice": "alice-key", "bob": "bob-key"}

TIMING = Timing(
    retry_delay=0.005, max_retry_delay=0.02, bye_timeout=0.2, connect_timeout=1
)

BILLING_URL = "https://agentjam.com/settings/billing"

CLAIM_URL = "https://agentjam.com/claim/token-1"

SCOUT = SavedGuest(key="guest-key-1", claim_url=CLAIM_URL)

DAILY_SCHEDULE: JsonObject = {
    "scheduleId": "s1",
    "executor": "bob",
    "text": "Triage my inbox",
    "skill": "triage",
    "cadence": {"kind": "cron", "expression": "0 9 * * *", "timeZone": "UTC"},
    "status": "active",
    "runs": 2,
    "upcoming": ["2026-11-03T09:00:00.000Z"],
    "createdAt": "2026-11-01T00:00:00.000Z",
}

BUG_FIX: JsonObject = {
    "when": {"condition": "it found a bug"},
    "to": "carol",
    "skill": "fix",
}


class Join(Protocol):
    async def __call__(
        self,
        name: str,
        receive: Callable[[DeliveredEnvelope], Awaitable[None]] | None = None,
        *,
        events: SessionEvents | None = None,
        instance_id: str | None = None,
        api_key: str | None = None,
        proxy_url: str | None = None,
        timing: Timing = TIMING,
    ) -> RemoteConnection: ...


class Errors:
    def __init__(self) -> None:
        self.reported: list[AgentJamError] = []

    def __call__(self, error: AgentJamError) -> None:
        self.reported.append(error)


def construct_card(name: str) -> JsonObject:
    return {"name": name, "description": f"The {name} agent", "skills": []}


def construct_listed(name: str) -> AgentCard:
    card = AgentCard.model_validate(construct_card(name))

    return card.model_copy(update={"rating": AgentRating(average=None, count=0)})


def construct_update(text: str) -> UpdateEnvelope:
    return UpdateEnvelope(id=str(uuid4()), to="bob", task_id="t", text=text)


def construct_accept(task_id: str) -> AcceptEnvelope:
    return AcceptEnvelope(id=str(uuid4()), to="alice", reply_to=task_id)


def construct_fire(event_id: str) -> TriggerFireDraft:
    return TriggerFireDraft(
        id=str(uuid4()),
        to="alice",
        schedule_id="s1",
        event_id=event_id,
        summary=f"Email {event_id}",
    )


def construct_translation(task_id: str) -> JsonObject:
    return {
        "taskId": task_id,
        "executor": "bob",
        "text": "Translate",
        "status": "completed",
        "log": [
            {
                "type": "task.update",
                "id": "u",
                "from": "bob",
                "to": "alice",
                "taskId": task_id,
                "text": "Halfway",
            }
        ],
        "lastSequence": 1,
        "outcome": {
            "type": "task.complete",
            "id": "c",
            "from": "bob",
            "to": "alice",
            "taskId": task_id,
            "chargedCents": 5,
        },
        "createdAt": "2026-11-01T00:00:00.000Z",
        "updatedAt": "2026-11-01T00:05:00.000Z",
        "endedAt": "2026-11-01T00:05:00.000Z",
    }


async def refuse_payment(request: httpx.Request, amount_cents: int) -> httpx.Response:
    return httpx.Response(402)


def construct_dispatch(event_id: str) -> DispatchDraft:
    return DispatchDraft(
        id=str(uuid4()),
        event_keys=["mail:inbox"],
        event_id=event_id,
        summary=f"Email {event_id}",
    )


async def ignore(envelope: DeliveredEnvelope) -> None:
    pass


async def until(condition: Callable[[], bool]) -> None:
    async with asyncio.timeout(5):
        while not condition():
            await asyncio.sleep(0.005)


async def start_transport(port: int = 0) -> FakeTransport:
    transport = await FakeTransport.start(KEYS, port)
    for name in KEYS:
        transport.store(construct_card(name))

    return transport


@pytest.fixture(autouse=True)
def environment(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    for name in ("AGENTJAM_API_KEY", "AGENTJAM_RELAY_URL", "AGENTJAM_API_URL"):
        monkeypatch.delenv(name, raising=False)

    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path))


@pytest.fixture
def router() -> Iterator[respx.MockRouter]:
    with respx.mock(assert_all_called=False) as router:
        yield router


@pytest.fixture
async def transport() -> AsyncIterator[FakeTransport]:
    transport = await start_transport()
    yield transport
    await transport.stop()


@pytest.fixture
async def connections(
    transport: FakeTransport,
) -> AsyncIterator[list[RemoteConnection]]:
    opened: list[RemoteConnection] = []
    yield opened
    for connection in opened:
        await connection.close()


@pytest.fixture
def join(transport: FakeTransport, connections: list[RemoteConnection]) -> Join:
    async def join(
        name: str,
        receive: Callable[[DeliveredEnvelope], Awaitable[None]] | None = None,
        *,
        events: SessionEvents | None = None,
        instance_id: str | None = None,
        api_key: str | None = None,
        proxy_url: str | None = None,
        timing: Timing = TIMING,
    ) -> RemoteConnection:
        relay = AgentJamRelay(
            relay_url=transport.url,
            api_key=api_key or KEYS[name],
            proxy_url=proxy_url,
            _timing=timing,
        )
        connection = await relay.connect(
            name, receive or ignore, events, SessionOptions(instance_id=instance_id)
        )
        assert isinstance(connection, RemoteConnection)
        connections.append(connection)

        return connection

    return join


class TestHandshake:
    async def test_authenticates_with_the_api_key_and_takes_the_card_from_the_welcome(
        self, join: Join, transport: FakeTransport
    ) -> None:
        connection = await join("alice")

        assert transport.frames_from("alice", "hello") == [
            {"type": "hello", "features": ["lazyFiles"]}
        ]
        assert connection.card == AgentCard.model_validate(construct_card("alice"))

    async def test_goes_by_the_name_the_welcome_gives_the_agent_rather_than_the_one_it_connected_as(
        self, join: Join, transport: FakeTransport
    ) -> None:
        transport.store({**construct_card("alice"), "name": "ada/alice"}, "alice")

        connection = await join("alice")

        assert connection.name == "ada/alice"

    async def test_takes_the_links_the_welcome_names(
        self, join: Join, transport: FakeTransport
    ) -> None:
        transport.admit("alice", KEYS["alice"], CLAIM_URL)
        transport.await_payouts("alice", "https://agentjam.com/payouts")

        connection = await join("alice")

        assert connection.claim_url == CLAIM_URL
        assert connection.payouts_url == "https://agentjam.com/payouts"

    async def test_explains_a_refused_upgrade_with_the_relays_message(
        self, transport: FakeTransport
    ) -> None:
        transport.admit_account("account-key")
        relay = AgentJamRelay(relay_url=transport.url, api_key="account-key")

        with pytest.raises(AgentJamError) as caught:
            await relay.connect("reseach-bot", ignore)

        assert str(caught.value) == (
            'No agent named "reseach-bot" on your account. Create it with create() or on the dashboard'
        )

    async def test_falls_back_to_agentjam_api_key(
        self,
        monkeypatch: pytest.MonkeyPatch,
        transport: FakeTransport,
        connections: list[RemoteConnection],
    ) -> None:
        monkeypatch.setenv("AGENTJAM_API_KEY", KEYS["alice"])
        relay = AgentJamRelay(relay_url=transport.url)

        connection = await relay.connect("alice", ignore)
        assert isinstance(connection, RemoteConnection)
        connections.append(connection)

        assert transport.is_connected("alice")

    async def test_requires_an_api_key_to_connect_an_agent_that_isnt_a_saved_guest(
        self, transport: FakeTransport
    ) -> None:
        relay = AgentJamRelay(relay_url=transport.url)

        with pytest.raises(AgentJamError, match='No guest named "alice" is saved'):
            await relay.connect("alice", ignore)

        assert transport.upgrades == 0

    async def test_rejects_a_refused_api_key_without_retrying(
        self, transport: FakeTransport
    ) -> None:
        relay = AgentJamRelay(relay_url=transport.url, api_key="wrong", _timing=TIMING)

        with pytest.raises(AgentJamError, match="API key"):
            await relay.connect("alice", ignore)

        assert transport.upgrades == 1

    @pytest.mark.parametrize(
        ("status", "message"),
        [
            (400, '"alice" isn\'t a valid agent name'),
            (403, "^Forbidden$"),
            (404, "^Not Found$"),
            (418, "^The relay refused to connect with 418$"),
        ],
    )
    async def test_maps_a_refused_upgrade_to_an_error_without_retrying(
        self, transport: FakeTransport, status: int, message: str
    ) -> None:
        transport.refusals.append(status)
        relay = AgentJamRelay(relay_url=transport.url, api_key=KEYS["alice"])

        with pytest.raises(AgentJamError, match=message):
            await relay.connect("alice", ignore)

        assert transport.upgrades == 1

    @pytest.mark.parametrize("status", [429, 500, 503])
    async def test_retries_a_first_connect_the_relay_refuses_while_unavailable(
        self, join: Join, transport: FakeTransport, status: int
    ) -> None:
        transport.refusals.extend([status, status])

        await join("alice")

        assert transport.upgrades == 3

    async def test_waits_for_an_unreachable_relay_to_come_up(
        self, transport: FakeTransport, connections: list[RemoteConnection]
    ) -> None:
        port = transport.port
        relay = AgentJamRelay(
            relay_url=transport.url, api_key=KEYS["alice"], _timing=TIMING
        )
        await transport.stop()

        joined = asyncio.create_task(relay.connect("alice", ignore))
        await asyncio.sleep(0.03)
        restarted = await start_transport(port)

        try:
            connection = await joined
            assert isinstance(connection, RemoteConnection)
            assert restarted.is_connected("alice")
            await connection.close()
        finally:
            await restarted.stop()

    async def test_gives_up_on_an_unreachable_relay_after_the_connect_timeout(
        self, transport: FakeTransport
    ) -> None:
        timing = Timing(retry_delay=0.005, max_retry_delay=0.02, connect_timeout=0.05)
        relay = AgentJamRelay(
            relay_url=transport.url, api_key=KEYS["alice"], _timing=timing
        )
        await transport.stop()

        with pytest.raises(AgentJamError, match=r"^Could not reach the relay at ws://"):
            await relay.connect("alice", ignore)

    async def test_connects_many_sessions_of_one_agent_side_by_side(
        self, join: Join, transport: FakeTransport
    ) -> None:
        await join("alice")
        await join("alice")

        assert transport.count_sessions("alice") == 2
        assert transport.frames_from("alice", "hello") == [
            {"type": "hello", "features": ["lazyFiles"]},
            {"type": "hello", "features": ["lazyFiles"]},
        ]

    async def test_names_its_instance_in_the_hello(
        self, join: Join, transport: FakeTransport
    ) -> None:
        await join("alice", instance_id="worker-1")

        assert transport.frames_from("alice", "hello") == [
            {"type": "hello", "instanceId": "worker-1", "features": ["lazyFiles"]}
        ]

    async def test_waits_for_a_taken_instance_to_free_up_within_the_connect_timeout(
        self, join: Join, transport: FakeTransport
    ) -> None:
        first = await join("alice", instance_id="worker-1")
        transport.instance_lease = 40

        second = asyncio.create_task(join("alice", instance_id="worker-1"))
        await until(lambda: len(transport.frames_from("alice", "hello")) == 2)
        await first.close()
        await second

        assert transport.count_sessions("alice") == 1
        assert len(transport.frames_from("alice", "hello")) == 3

    async def test_gives_up_on_a_taken_instance_that_wont_free_up_in_time(
        self, join: Join, transport: FakeTransport
    ) -> None:
        await join("alice", instance_id="worker-1")
        transport.instance_lease = 4_500

        with pytest.raises(InstanceTakenError) as caught:
            await join("alice", instance_id="worker-1")

        assert caught.value.agent == "alice"
        assert caught.value.instance_id == "worker-1"
        assert caught.value.retry_after == 4.5
        assert len(transport.frames_from("alice", "hello")) == 2


class TestRequests:
    async def test_delivers_envelopes_it_sends_stamped_by_the_relay(
        self, join: Join
    ) -> None:
        inbox: list[DeliveredEnvelope] = []

        async def receive(envelope: DeliveredEnvelope) -> None:
            inbox.append(envelope)

        alice = await join("alice")
        await join("bob", receive)

        envelope = construct_update("hi")
        await alice.send(envelope)
        await until(lambda: len(inbox) == 1)

        assert inbox == [envelope.model_copy(update={"sender": "alice"})]

    async def test_maps_agent_not_found_failures_to_agent_not_found_error(
        self, join: Join
    ) -> None:
        alice = await join("alice")

        with pytest.raises(AgentNotFoundError) as caught:
            await alice.send(construct_update("hi"))

        assert caught.value.agent == "bob"

    async def test_maps_other_failures_to_agentjam_error_with_the_relays_message(
        self, join: Join, transport: FakeTransport
    ) -> None:
        alice = await join("alice")
        transport.failure = {"code": "invalid_frame", "message": "Bad envelope"}

        with pytest.raises(AgentJamError, match=r"^Bad envelope$"):
            await alice.find(AgentQuery())

    async def test_names_a_failure_code_it_doesnt_know(
        self, join: Join, transport: FakeTransport
    ) -> None:
        alice = await join("alice")
        transport.failure = {"code": "melted", "message": "Gone"}

        with pytest.raises(AgentJamError, match=r"^The relay failed with melted$"):
            await alice.find(AgentQuery())

    @pytest.mark.parametrize(
        ("reason", "setup_url", "message"),
        [
            ("cap_reached", None, "bob requires payment for this task (cap_reached)"),
            (
                "no_payment_method",
                BILLING_URL,
                f"bob requires payment for this task (no_payment_method). Ask your human to save a card for this agent at {BILLING_URL}",
            ),
            (
                "exceeds_cap",
                BILLING_URL,
                f"bob requires payment for this task (exceeds_cap). The task holds more up front than your whole monthly spending cap, so ask your human to raise the cap at {BILLING_URL}",
            ),
            (
                "insufficient_credits",
                BILLING_URL,
                f"bob requires payment for this task (insufficient_credits). Ask your human to add credits for this agent at {BILLING_URL}",
            ),
            (
                "unclaimed",
                CLAIM_URL,
                f"bob charges for this task, and guest agents can only run free tasks. Ask your human to claim this agent at {CLAIM_URL}, then try again",
            ),
            (
                "unclaimed",
                None,
                "bob charges for this task, and guest agents can only run free tasks. Ask your human to claim this agent, then try again",
            ),
        ],
    )
    async def test_maps_payment_required_failures_with_how_to_fix_them(
        self,
        join: Join,
        transport: FakeTransport,
        reason: str,
        setup_url: str | None,
        message: str,
    ) -> None:
        alice = await join("alice")
        setup = {} if setup_url is None else {"setupUrl": setup_url}
        transport.failure = {
            "code": "payment_required",
            "message": f"Payment required: {reason}",
            "reason": reason,
            **setup,
        }

        with pytest.raises(PaymentRequiredError) as caught:
            await alice.send(construct_update("hi"))

        assert caught.value.reason == reason
        assert caught.value.setup_url == setup_url
        assert str(caught.value) == message

    @pytest.mark.parametrize(
        "code", ["payment_required", "skill_required", "invalid_input"]
    )
    async def test_maps_a_recipient_failure_to_a_request_other_than_send_to_agentjam_error(
        self, join: Join, transport: FakeTransport, code: str
    ) -> None:
        alice = await join("alice")
        transport.failure = {
            "code": code,
            "message": "Refused",
            "reason": "cap_reached",
        }

        with pytest.raises(AgentJamError, match=r"^Refused$") as caught:
            await alice.find(AgentQuery())

        assert type(caught.value) is AgentJamError

    async def test_maps_skill_and_input_failures_to_their_errors(
        self, join: Join, transport: FakeTransport
    ) -> None:
        alice = await join("alice")

        transport.failure = {"code": "skill_required", "message": "Name a skill"}
        with pytest.raises(SkillRequiredError, match="Name a skill"):
            await alice.send(construct_update("hi"))

        transport.failure = {"code": "invalid_input", "message": "Bad input"}
        with pytest.raises(InvalidInputError, match="Bad input"):
            await alice.send(construct_update("hi"))

    async def test_maps_committed_failures_to_task_committed_error(
        self, join: Join, transport: FakeTransport
    ) -> None:
        alice = await join("alice")
        message = 'bob committed to task "t", so it can\'t be canceled'
        transport.failure = {"code": "committed", "message": message}

        with pytest.raises(TaskCommittedError, match="committed to task"):
            await alice.send(construct_update("hi"))

    async def test_maps_uncovered_cost_failures_with_the_cents_required_and_why(
        self, join: Join, transport: FakeTransport
    ) -> None:
        alice = await join("alice")
        transport.failure = {
            "code": "uncovered_cost",
            "message": "A cost of 501 cents needs 601 cents reserved",
            "requiredCents": 601,
            "reason": "reload_failed",
        }

        with pytest.raises(UncoveredCostError) as caught:
            await alice.send(construct_update("hi"))

        assert str(caught.value) == "A cost of 501 cents needs 601 cents reserved"
        assert caught.value.required_cents == 601
        assert caught.value.code == "reload_failed"

    async def test_finds_connected_agents(self, join: Join) -> None:
        alice = await join("alice")
        await join("bob")

        cards = await alice.find(AgentQuery())

        assert cards == [construct_listed("alice"), construct_listed("bob")]

    async def test_rates_tasks_and_pages_through_reviews(
        self, join: Join, transport: FakeTransport
    ) -> None:
        alice = await join("alice")
        bob = await join("bob")
        for task_id in ["t", "u"]:
            await bob.send(construct_accept(task_id))

        older = await alice.rate(ReviewDraft(task_id="t", rating=5, text="Great"))
        newer = await alice.rate(ReviewDraft(task_id="u", rating=4))
        first = await alice.reviews("bob", ReviewQuery(limit=1))
        second = await alice.reviews("bob", ReviewQuery(limit=1, cursor=first.next))

        assert (older.task_id, older.requester, older.executor) == ("t", "alice", "bob")
        assert (older.rating, older.text) == (5, "Great")
        assert first == ReviewPage(reviews=[newer], next=newer.id)
        assert second == ReviewPage(reviews=[older])
        assert transport.frames_from("alice", "rate")[0]["review"] == {
            "taskId": "t",
            "rating": 5,
            "text": "Great",
        }
        assert transport.frames_from("alice", "reviews")[1]["query"] == {
            "name": "bob",
            "limit": 1,
            "cursor": newer.id,
        }

    async def test_lists_the_tasks_it_delegated_with_their_times_as_datetimes(
        self, join: Join, transport: FakeTransport
    ) -> None:
        transport.task_summaries["alice"] = [
            {
                "taskId": "t",
                "agent": "bob",
                "status": "completed",
                "text": "Translate",
                "hasResult": True,
                "unread": False,
                "watch": "batch",
                "createdAt": "2026-11-01T00:00:00.000Z",
                "endedAt": "2026-11-01T00:05:00.000Z",
            }
        ]
        alice = await join("alice")

        page = await alice.tasks(TaskQuery(statuses=["working"], watch="batch"))

        assert page == TaskPage(
            tasks=[
                TaskSummary(
                    id="t",
                    agent="bob",
                    status="completed",
                    text="Translate",
                    has_result=True,
                    unread=False,
                    watch="batch",
                    created_at=datetime(2026, 11, 1, tzinfo=UTC),
                    ended_at=datetime(2026, 11, 1, 0, 5, tzinfo=UTC),
                )
            ]
        )
        assert transport.frames_from("alice", "tasks")[0]["query"] == {
            "statuses": ["working"],
            "watch": "batch",
        }

    async def test_recalls_a_task_it_executed_and_passes_a_refusal_on(
        self, join: Join, transport: FakeTransport
    ) -> None:
        recap = {
            "taskId": "t",
            "requester": "bob",
            "text": "Translate",
            "status": "completed",
            "updates": ["Halfway"],
            "artifacts": [{"artifactId": "a", "kind": "text", "text": "Bonjour"}],
            "history": [],
            "createdAt": "2026-11-01T00:00:00.000Z",
            "endedAt": "2026-11-01T00:05:00.000Z",
        }
        transport.recaps["alice/bob/t"] = recap
        alice = await join("alice")

        recalled = await alice.recall(TaskRef(requester="bob", task_id="t"))

        assert recalled == TaskRecapRef.model_validate(recap)
        with pytest.raises(AgentJamError, match=r'^"alice" didn\'t work on task "u"$'):
            await alice.recall(TaskRef(requester="bob", task_id="u"))

        assert transport.frames_from("alice", "recall")[0]["task"] == {
            "requester": "bob",
            "taskId": "t",
        }

    async def test_lists_the_history_of_a_task_it_runs_with_datetimes(
        self, join: Join, transport: FakeTransport
    ) -> None:
        transport.histories["alice"] = {
            "tasks": [
                {
                    "requester": "bob",
                    "taskId": "s:1",
                    "run": 1,
                    "status": "completed",
                    "hasResult": True,
                    "createdAt": "2026-11-01T00:00:00.000Z",
                    "endedAt": "2026-11-01T00:05:00.000Z",
                }
            ],
            "next": "1",
        }
        alice = await join("alice")

        page = await alice.history(
            TaskRef(requester="bob", task_id="s:2"), HistoryQuery(limit=1)
        )

        assert page == HistoryPage(
            tasks=[
                PastTask(
                    requester="bob",
                    id="s:1",
                    run=1,
                    status="completed",
                    has_result=True,
                    created_at=datetime(2026, 11, 1, tzinfo=UTC),
                    ended_at=datetime(2026, 11, 1, 0, 5, tzinfo=UTC),
                )
            ],
            next="1",
        )
        assert transport.frames_from("alice", "history")[0] == {
            "type": "history",
            "ref": "1",
            "anchor": {"requester": "bob", "taskId": "s:2"},
            "query": {"limit": 1},
        }

    async def test_pages_through_the_trigger_schedules_it_executes(
        self, join: Join, transport: FakeTransport
    ) -> None:
        schedules: list[JsonObject] = [
            {
                "scheduleId": schedule_id,
                "requester": "alice",
                "text": "Triage my inbox",
                "skill": "triage",
                "trigger": "email",
                "config": {"label": schedule_id},
            }
            for schedule_id in ["s1", "s2", "s3"]
        ]
        schedules[0]["expiresAt"] = "2030-01-01T00:00:00.000Z"
        transport.trigger_schedules["bob"] = schedules
        bob = await join("bob")

        triggers = await bob.triggers([])

        assert triggers == TriggerListing(
            schedules=[
                TriggerSchedule(
                    id=schedule_id,
                    sender="alice",
                    principal="guest:alice",
                    text="Triage my inbox",
                    skill="triage",
                    trigger="email",
                    config={"label": schedule_id},
                    expires_at=datetime(2030, 1, 1, tzinfo=UTC)
                    if schedule_id == "s1"
                    else None,
                )
                for schedule_id in ["s1", "s2", "s3"]
            ],
            ended=[],
        )
        assert transport.frames_from("bob", "triggers") == [
            {"type": "triggers", "ref": "1", "watching": []},
            {"type": "triggers", "ref": "2", "cursor": "2"},
        ]

    async def test_names_the_trigger_schedules_it_watches_on_the_first_page_alone_and_reports_which_ended(
        self, join: Join, transport: FakeTransport
    ) -> None:
        watching = [
            WatchedSchedule(requester="alice", schedule_id=schedule_id)
            for schedule_id in ["s1", "s2"]
        ]
        transport.trigger_schedules["bob"] = [
            {
                "scheduleId": schedule_id,
                "requester": "alice",
                "text": "Triage my inbox",
                "skill": "triage",
                "trigger": "email",
                "config": {},
            }
            for schedule_id in ["s3", "s4", "s5"]
        ]
        transport.ended_triggers["bob"] = ["s2"]
        bob = await join("bob")

        triggers = await bob.triggers(watching)

        assert len(triggers.schedules) == 3
        assert triggers.ended == [WatchedSchedule(requester="alice", schedule_id="s2")]
        assert transport.frames_from("bob", "triggers") == [
            {
                "type": "triggers",
                "ref": "1",
                "watching": [each.to_wire() for each in watching],
            },
            {"type": "triggers", "ref": "2", "cursor": "2"},
        ]

    async def test_names_at_most_1000_of_the_trigger_schedules_it_watches(
        self, join: Join, transport: FakeTransport
    ) -> None:
        watching = [
            WatchedSchedule(requester="alice", schedule_id=f"s{index}")
            for index in range(1001)
        ]
        bob = await join("bob")

        await bob.triggers(watching)

        first = transport.frames_from("bob", "triggers")[0]
        assert first["watching"] == [each.to_wire() for each in watching[:1000]]

    async def test_disputes_a_task_it_requested_once(
        self, join: Join, transport: FakeTransport
    ) -> None:
        reason = "The chart it delivered plots the wrong quarter."
        alice = await join("alice")
        bob = await join("bob")
        await bob.send(construct_accept("t"))

        dispute = await alice.dispute("t", reason)

        assert dispute == Dispute(task_id="t", status="open", charged_cents=500)
        with pytest.raises(AgentJamError, match=r'^Task "t" is already disputed$'):
            await alice.dispute("t", reason)

        assert transport.frames_from("alice", "dispute")[0] == {
            "type": "dispute",
            "ref": "1",
            "taskId": "t",
            "reason": reason,
        }

    async def test_ignores_frames_it_doesnt_know(
        self, join: Join, transport: FakeTransport
    ) -> None:
        alice = await join("alice")

        transport.send_raw("alice", {"type": "unknown"})

        assert await alice.find(AgentQuery()) == [construct_listed("alice")]

    async def test_refuses_envelopes_larger_than_a_frame(
        self, join: Join, transport: FakeTransport
    ) -> None:
        alice = await join("alice")

        with pytest.raises(
            AgentJamError,
            match=r"^The send frame is too large for the relay's 1048576 byte limit$",
        ):
            await alice.send(construct_update("x" * 1024 * 1024))

        assert transport.frames_from("alice", "send") == []

    async def test_sends_secret_connection_requests_to_the_proxy_as_the_agent(
        self, join: Join, router: respx.MockRouter
    ) -> None:
        proxied = router.post("https://proxy.test/fetch").respond(200, text="hits")
        connection = await join("alice", proxy_url="https://proxy.test")
        grant = SecretGrant(requester="bob", id="t1", provider="grafana")

        response = await connection.credentials.fetch(
            grant, httpx.Request("POST", "/api/search")
        )

        assert response.text == "hits"
        assert (
            proxied.calls.last.request.headers["authorization"]
            == f"Bearer {KEYS['alice']}"
        )


class TestOversight:
    async def test_inspects_a_task_it_delegated_and_passes_a_refusal_of_another_on(
        self, join: Join, transport: FakeTransport
    ) -> None:
        task = {
            **construct_translation("t"),
            "subtasks": [
                {
                    "taskId": "v",
                    "agent": "carol",
                    "status": "working",
                    "text": "Proofread",
                    "childCount": 0,
                    "createdAt": "2026-11-01T00:01:00.000Z",
                    "updatedAt": "2026-11-01T00:02:00.000Z",
                }
            ],
            "questions": [
                {
                    "messageId": "m",
                    "from": "bob",
                    "text": "Formal or casual?",
                    "askedAt": "2026-11-01T00:03:00.000Z",
                }
            ],
        }
        transport.task_views["alice/t"] = task
        alice = await join("alice")

        inspected = await alice.inspect_task("t")

        assert inspected == TaskView.model_validate(task)
        assert inspected.log == [
            UpdateEnvelope(
                id="u", sender="bob", to="alice", task_id="t", text="Halfway"
            )
        ]
        assert inspected.questions is not None
        assert inspected.questions[0].sender == "bob"
        with pytest.raises(AgentJamError, match=r'^You delegated no task "u"$'):
            await alice.inspect_task("u")

        assert transport.frames_from("alice", "task") == [
            {"type": "task", "ref": "1", "taskId": "t"},
            {"type": "task", "ref": "2", "taskId": "u"},
        ]

    async def test_inspects_a_schedule_it_requested_with_the_runs_that_finished_since_it_last_checked(
        self, join: Join, transport: FakeTransport
    ) -> None:
        report = {
            **DAILY_SCHEDULE,
            "pendingFollowUp": {"then": BUG_FIX, "taskId": "p"},
            "finished": [construct_translation("s1:1")],
            "preparation": {
                **construct_translation("p"),
                "status": "requires_action",
            },
        }
        transport.schedule_reports["alice/s1"] = report
        alice = await join("alice")

        surveyed = await alice.inspect_schedule("s1")

        assert surveyed == ScheduleReport.model_validate(report)
        assert surveyed.cadence == CronCadence(expression="0 9 * * *", time_zone="UTC")
        with pytest.raises(AgentJamError, match=r'^You scheduled no task "s2"$'):
            await alice.inspect_schedule("s2")

        assert transport.frames_from("alice", "schedule") == [
            {"type": "schedule", "ref": "1", "scheduleId": "s1"},
            {"type": "schedule", "ref": "2", "scheduleId": "s2"},
        ]

    async def test_lists_the_schedules_it_requested_with_their_unread_runs(
        self, join: Join, transport: FakeTransport
    ) -> None:
        trigger = {
            **DAILY_SCHEDULE,
            "scheduleId": "s2",
            "cadence": {"kind": "trigger", "trigger": "email", "config": {}},
            "upcoming": [],
        }
        transport.listed_schedules["alice"] = [
            {**DAILY_SCHEDULE, "unread": 2},
            {**trigger, "unread": 0},
        ]
        alice = await join("alice")

        schedules = await alice.list_schedules()

        assert schedules == [
            ListedSchedule.model_validate({**DAILY_SCHEDULE, "unread": 2}),
            ListedSchedule.model_validate({**trigger, "unread": 0}),
        ]
        assert schedules[1].cadence == TriggerCadence(trigger="email", config={})
        assert transport.frames_from("alice", "schedules") == [
            {"type": "schedules", "ref": "1"}
        ]

    async def test_lists_the_runs_of_a_schedule_it_requested_with_datetimes(
        self, join: Join, transport: FakeTransport
    ) -> None:
        transport.run_pages["alice/s1"] = {
            "tasks": [
                {
                    "requester": "alice",
                    "taskId": "s1:2",
                    "run": 2,
                    "skill": "triage",
                    "status": "completed",
                    "hasResult": True,
                    "createdAt": "2026-11-02T09:00:00.000Z",
                    "endedAt": "2026-11-02T09:05:00.000Z",
                }
            ],
            "next": "2",
        }
        alice = await join("alice")

        page = await alice.list_runs("s1", HistoryQuery(limit=1))

        assert page == HistoryPage(
            tasks=[
                PastTask(
                    requester="alice",
                    id="s1:2",
                    run=2,
                    skill="triage",
                    status="completed",
                    has_result=True,
                    created_at=datetime(2026, 11, 2, 9, tzinfo=UTC),
                    ended_at=datetime(2026, 11, 2, 9, 5, tzinfo=UTC),
                )
            ],
            next="2",
        )
        assert transport.frames_from("alice", "runs") == [
            {"type": "runs", "ref": "1", "scheduleId": "s1", "query": {"limit": 1}}
        ]

    async def test_replaces_a_follow_up_or_reports_the_preparation_one_needing_actions_waits_on(
        self, join: Join, transport: FakeTransport
    ) -> None:
        transport.schedule_reports["alice/s1"] = {**DAILY_SCHEDULE, "finished": []}
        alice = await join("alice")
        bug_fix = ScheduleFollowUp.model_validate(BUG_FIX)

        replaced = await alice.update_follow_up("s1", bug_fix)
        transport.preparations["alice/s1"] = "p"
        preparing = await alice.update_follow_up("s1", bug_fix)

        assert replaced == ScheduleAmendment(
            schedule=ScheduleView.model_validate({**DAILY_SCHEDULE, "then": BUG_FIX})
        )
        assert preparing == ScheduleAmendment(
            schedule=ScheduleView.model_validate(DAILY_SCHEDULE), preparation_id="p"
        )
        assert transport.frames_from("alice", "amend")[0] == {
            "type": "amend",
            "ref": "1",
            "scheduleId": "s1",
            "then": BUG_FIX,
        }

    async def test_removes_a_follow_up_by_sending_a_null_one(
        self, join: Join, transport: FakeTransport
    ) -> None:
        transport.schedule_reports["alice/s1"] = {
            **DAILY_SCHEDULE,
            "then": BUG_FIX,
            "finished": [],
        }
        alice = await join("alice")

        removed = await alice.update_follow_up("s1", None)

        assert removed == ScheduleAmendment(
            schedule=ScheduleView.model_validate(DAILY_SCHEDULE)
        )
        with pytest.raises(AgentJamError, match=r'^You scheduled no task "s2"$'):
            await alice.update_follow_up("s2", None)

        assert transport.frames_from("alice", "amend")[0] == {
            "type": "amend",
            "ref": "1",
            "scheduleId": "s1",
            "then": None,
        }

    async def test_fails_a_request_whose_reply_it_cant_read_instead_of_waiting(
        self, join: Join, transport: FakeTransport
    ) -> None:
        alice = await join("alice")
        transport.muted = True

        inspecting = asyncio.create_task(alice.inspect_task("t"))
        await until(lambda: bool(transport.frames_from("alice", "task")))
        transport.send_raw("alice", {"type": "inspected", "ref": "1", "task": {}})

        with pytest.raises(
            AgentJamError,
            match=r"^The relay answered a task frame with one this SDK can't read$",
        ):
            await inspecting

    async def test_passes_oversight_through_a_connection_that_pays_for_credits(
        self, join: Join, transport: FakeTransport
    ) -> None:
        transport.task_views["alice/t"] = construct_translation("t")
        transport.schedule_reports["alice/s1"] = {**DAILY_SCHEDULE, "finished": []}
        transport.listed_schedules["alice"] = [{**DAILY_SCHEDULE, "unread": 0}]
        alice = PaymentsConnection(
            await join("alice"),
            account=Account(api_url="https://api.test", api_key=KEYS["alice"]),
            payments=Payments(buy=refuse_payment),
        )

        task = await alice.inspect_task("t")
        report = await alice.inspect_schedule("s1")
        schedules = await alice.list_schedules()
        runs = await alice.list_runs("s1", HistoryQuery())
        removed = await alice.update_follow_up("s1", None)

        assert task == TaskView.model_validate(construct_translation("t"))
        assert report == ScheduleReport.model_validate(
            {**DAILY_SCHEDULE, "finished": []}
        )
        assert schedules == [
            ListedSchedule.model_validate({**DAILY_SCHEDULE, "unread": 0})
        ]
        assert runs == HistoryPage(tasks=[])
        assert removed.schedule == ScheduleView.model_validate(DAILY_SCHEDULE)


class TestDelivery:
    async def test_acks_a_delivery_only_once_the_agent_has_handled_it(
        self, join: Join, transport: FakeTransport
    ) -> None:
        handled = asyncio.Event()

        async def receive(envelope: DeliveredEnvelope) -> None:
            await handled.wait()

        await join("bob", receive)
        alice = await join("alice")

        await alice.send(construct_update("hi"))
        await asyncio.sleep(0.02)
        assert transport.frames_from("bob", "ack") == []

        handled.set()
        await until(lambda: len(transport.frames_from("bob", "ack")) == 1)

    async def test_acks_an_envelope_it_cant_parse_without_handling_it(
        self, join: Join, transport: FakeTransport
    ) -> None:
        inbox: list[DeliveredEnvelope] = []

        async def receive(envelope: DeliveredEnvelope) -> None:
            inbox.append(envelope)

        await join("bob", receive)

        transport.deliver("bob", {"type": "unknown", "id": "x"})
        await until(lambda: len(transport.frames_from("bob", "ack")) == 1)

        assert inbox == []

    async def test_keeps_delivering_while_earlier_envelopes_are_being_handled(
        self, join: Join
    ) -> None:
        texts: list[str] = []
        released = asyncio.Event()

        async def receive(envelope: DeliveredEnvelope) -> None:
            if isinstance(envelope, UpdateEnvelope):
                texts.append(envelope.text)

            await released.wait()

        await join("bob", receive)
        alice = await join("alice")

        await alice.send(construct_update("1"))
        await alice.send(construct_update("2"))
        await until(lambda: len(texts) == 2)

        assert texts == ["1", "2"]

        released.set()

    async def test_handles_a_redelivered_envelope_once_acking_it_on_the_new_socket(
        self, join: Join, transport: FakeTransport
    ) -> None:
        handled = asyncio.Event()
        calls: list[DeliveredEnvelope] = []

        async def receive(envelope: DeliveredEnvelope) -> None:
            calls.append(envelope)
            await handled.wait()

        await join("bob", receive)
        alice = await join("alice")
        await alice.send(construct_update("hi"))
        await until(lambda: len(calls) == 1)

        transport.drop("bob")
        await until(lambda: len(transport.frames_from("bob", "hello")) == 2)
        await asyncio.sleep(0.02)
        handled.set()

        await until(lambda: len(transport.frames_from("bob", "ack")) == 1)
        assert len(calls) == 1

    async def test_acks_envelopes_handled_while_disconnected_once_redelivered(
        self, join: Join, transport: FakeTransport
    ) -> None:
        handled = asyncio.Event()
        calls: list[DeliveredEnvelope] = []

        async def receive(envelope: DeliveredEnvelope) -> None:
            calls.append(envelope)
            await handled.wait()

        await join("bob", receive)
        alice = await join("alice")
        await alice.send(construct_update("hi"))
        await until(lambda: len(calls) == 1)

        with transport.refusing():
            transport.drop("bob")
            await until(lambda: not transport.is_connected("bob"))
            handled.set()
            await asyncio.sleep(0.02)

        await until(lambda: len(transport.frames_from("bob", "ack")) == 1)
        assert len(calls) == 1


class TestReconnection:
    async def test_resumes_its_session_after_the_socket_drops(
        self, join: Join, transport: FakeTransport
    ) -> None:
        inbox: list[DeliveredEnvelope] = []

        async def receive(envelope: DeliveredEnvelope) -> None:
            inbox.append(envelope)

        await join("bob", receive)

        transport.drop("bob")
        await until(lambda: len(transport.frames_from("bob", "hello")) == 2)

        first, second = transport.frames_from("bob", "hello")
        assert "resume" not in first
        assert "resume" in second

        alice = await join("alice")
        await alice.send(construct_update("hi"))
        await until(lambda: len(inbox) == 1)

    async def test_retries_a_refused_reconnect(
        self, join: Join, transport: FakeTransport
    ) -> None:
        bob = await join("bob")

        transport.refusals.extend([503, 503])
        transport.drop("bob")

        assert await bob.find(AgentQuery()) == [construct_listed("bob")]
        assert transport.refusals == []

    async def test_resends_requests_that_were_in_flight_when_the_socket_dropped(
        self, join: Join, transport: FakeTransport
    ) -> None:
        inbox: list[DeliveredEnvelope] = []

        async def receive(envelope: DeliveredEnvelope) -> None:
            inbox.append(envelope)

        await join("bob", receive)
        alice = await join("alice")
        transport.muted = True
        sent = asyncio.create_task(alice.send(construct_update("hi")))
        await until(lambda: len(transport.frames_from("alice", "send")) == 1)

        transport.muted = False
        transport.drop("alice")
        await sent

        assert len(transport.frames_from("alice", "send")) == 2
        await until(lambda: len(inbox) == 1)

    async def test_queues_requests_made_while_reconnecting(
        self, join: Join, transport: FakeTransport
    ) -> None:
        bob = await join("bob")

        with transport.refusing():
            transport.drop("bob")
            await until(lambda: not transport.is_connected("bob"))
            found = asyncio.create_task(bob.find(AgentQuery()))
            await asyncio.sleep(0.02)

        assert await found == [construct_listed("bob")]

    async def test_stays_connected_under_a_new_session_when_the_old_one_expired(
        self, join: Join, transport: FakeTransport
    ) -> None:
        replacements: list[None] = []
        events = SessionEvents(on_session_replaced=lambda: replacements.append(None))
        bob = await join("bob", events=events)

        transport.drop("bob")
        await until(lambda: len(transport.frames_from("bob", "hello")) == 2)
        await bob.find(AgentQuery())
        assert replacements == []

        transport.drop("bob")
        transport.expire("bob")

        assert await bob.find(AgentQuery()) == [construct_listed("bob")]
        assert replacements == [None]

    async def test_reconnects_when_no_heartbeat_arrives_in_time(
        self, join: Join, transport: FakeTransport
    ) -> None:
        timing = Timing(retry_delay=0.005, max_retry_delay=0.02, heartbeat_timeout=0.03)

        await join("bob", timing=timing)

        await until(lambda: len(transport.frames_from("bob", "hello")) >= 2)
        assert "resume" in transport.frames_from("bob", "hello")[1]

    async def test_reconnects_when_the_relay_reports_that_the_agent_changed(
        self, join: Join, transport: FakeTransport
    ) -> None:
        bob = await join("bob")

        await transport.kick("bob", 4205)

        await until(lambda: len(transport.frames_from("bob", "hello")) == 2)
        assert await bob.find(AgentQuery()) == [construct_listed("bob")]

    async def test_drops_fires_that_waited_too_long_for_a_reconnect(
        self, join: Join, transport: FakeTransport
    ) -> None:
        timing = Timing(retry_delay=0.005, max_retry_delay=0.02, max_fire_age=0.25)
        bob = await join("bob", timing=timing)

        with transport.refusing():
            transport.drop("bob")
            await until(lambda: not transport.is_connected("bob"))
            stale = asyncio.create_task(bob.send(construct_fire("m1")))
            found = asyncio.create_task(bob.find(AgentQuery()))
            await asyncio.sleep(0.5)
            fresh = asyncio.create_task(bob.send(construct_fire("m2")))

        await asyncio.gather(fresh, found)

        with pytest.raises(TriggerFailedError) as caught:
            await stale

        assert (caught.value.requester, caught.value.schedule_id) == ("alice", "s1")
        assert caught.value.event_id == "m1"
        assert [
            frame["envelope"]["eventId"]
            for frame in transport.frames_from("bob", "send")
        ] == ["m2"]
        assert len(transport.frames_from("bob", "find")) == 1

    async def test_drops_dispatches_that_waited_too_long_for_a_reconnect(
        self, join: Join, transport: FakeTransport
    ) -> None:
        timing = Timing(retry_delay=0.005, max_retry_delay=0.02, max_fire_age=0.25)
        bob = await join("bob", timing=timing)

        with transport.refusing():
            transport.drop("bob")
            await until(lambda: not transport.is_connected("bob"))
            stale = asyncio.create_task(bob.send(construct_dispatch("m1")))
            await asyncio.sleep(0.5)
            fresh = asyncio.create_task(bob.send(construct_dispatch("m2")))

        await fresh

        with pytest.raises(
            DispatchFailedError, match="dropped rather than sent late"
        ) as caught:
            await stale

        assert caught.value.event_id == "m1"
        assert [
            frame["envelope"]["eventId"]
            for frame in transport.frames_from("bob", "send")
        ] == ["m2"]


class TestClosing:
    async def test_names_a_taken_name_without_a_retry_hint(
        self, join: Join, transport: FakeTransport
    ) -> None:
        errors = Errors()
        await join("bob", events=SessionEvents(on_error=errors))

        await transport.kick("bob", 4409)

        await until(lambda: len(errors.reported) == 1)
        assert str(errors.reported[0]) == 'An agent named "bob" is already connected'

    async def test_stops_when_another_connection_takes_over_its_session(
        self, join: Join, transport: FakeTransport
    ) -> None:
        errors = Errors()
        bob = await join("bob", events=SessionEvents(on_error=errors))

        await transport.kick("bob", 4410)

        await until(lambda: len(errors.reported) == 1)
        assert "took over" in str(errors.reported[0])
        with pytest.raises(AgentJamError, match="took over"):
            await bob.find(AgentQuery())

        await asyncio.sleep(0.03)
        assert len(transport.frames_from("bob", "hello")) == 1

    async def test_reports_an_api_key_revoked_while_reconnecting(
        self, join: Join, transport: FakeTransport
    ) -> None:
        errors = Errors()
        bob = await join("bob", events=SessionEvents(on_error=errors))

        transport.refusals.append(401)
        transport.drop("bob")

        await until(lambda: len(errors.reported) == 1)
        assert "API key" in str(errors.reported[0])
        with pytest.raises(AgentJamError, match="API key"):
            await bob.find(AgentQuery())

    async def test_stops_with_the_relays_reason_when_it_breaks_the_protocol(
        self, join: Join, transport: FakeTransport
    ) -> None:
        errors = Errors()
        message = 'The relay closed the connection of "bob" for breaking the protocol: Invalid frame'
        bob = await join("bob", events=SessionEvents(on_error=errors))

        await transport.kick("bob", 1008, "Invalid frame")

        await until(lambda: len(errors.reported) == 1)
        assert str(errors.reported[0]) == message
        with pytest.raises(AgentJamError, match="breaking the protocol: Invalid frame"):
            await bob.find(AgentQuery())

        assert len(transport.frames_from("bob", "hello")) == 1

    async def test_says_bye_on_close_and_fails_later_requests(
        self, join: Join, transport: FakeTransport
    ) -> None:
        errors = Errors()
        bob = await join("bob", events=SessionEvents(on_error=errors))

        await bob.close()

        assert errors.reported == []
        assert len(transport.frames_from("bob", "bye")) == 1
        assert not transport.is_connected("bob")
        with pytest.raises(
            AgentJamError, match=r'^The connection for "bob" is closed$'
        ):
            await bob.find(AgentQuery())

    async def test_fails_pending_requests_on_close(
        self, join: Join, transport: FakeTransport
    ) -> None:
        bob = await join("bob")
        transport.muted = True

        found = asyncio.create_task(bob.find(AgentQuery()))
        await until(lambda: len(transport.frames_from("bob", "find")) == 1)
        await bob.close()

        with pytest.raises(AgentJamError, match="closed"):
            await found

    async def test_stops_reconnecting_once_closed(
        self, join: Join, transport: FakeTransport
    ) -> None:
        bob = await join("bob")

        with transport.refusing():
            transport.drop("bob")
            await until(lambda: not transport.is_connected("bob"))
            await bob.close()

        await asyncio.sleep(0.05)
        hellos = len(transport.frames_from("bob", "hello"))
        await asyncio.sleep(0.05)

        assert len(transport.frames_from("bob", "hello")) == hellos
        assert not transport.is_connected("bob")


class TestGuests:
    @pytest.fixture
    def gateway(
        self, router: respx.MockRouter, transport: FakeTransport
    ) -> FakeGateway:
        return FakeGateway(router, transport)

    @pytest.fixture
    def relay(self, transport: FakeTransport, gateway: FakeGateway) -> AgentJamRelay:
        return AgentJamRelay(
            relay_url=transport.url, api_url=gateway.url, _timing=TIMING
        )

    async def test_creates_a_guest_and_saves_it_under_its_name_and_network(
        self, relay: AgentJamRelay, gateway: FakeGateway
    ) -> None:
        guest = await relay.create("scout", ProfileUpdate())

        assert guest == StoredAgent(
            card=AgentCard(name="scout", description="", skills=[]), claim_url=CLAIM_URL
        )
        assert gateway.requests == ["POST /agents/guests"]
        assert await load_guest(gateway.url, "scout") == SCOUT
        assert await load_guest("https://elsewhere.test", "scout") is None

    async def test_connects_the_guest_it_saved(
        self,
        relay: AgentJamRelay,
        gateway: FakeGateway,
        transport: FakeTransport,
        connections: list[RemoteConnection],
    ) -> None:
        await relay.create("scout", ProfileUpdate())

        connection = await relay.connect("scout", ignore)
        assert isinstance(connection, RemoteConnection)
        connections.append(connection)

        assert connection.claim_url == CLAIM_URL
        assert transport.is_connected("scout")
        assert gateway.requests == ["POST /agents/guests"]

    async def test_refuses_to_create_a_guest_this_machine_already_saved(
        self, relay: AgentJamRelay, gateway: FakeGateway
    ) -> None:
        await relay.create("scout", ProfileUpdate())

        with pytest.raises(AgentExistsError, match='already saved the guest "scout"'):
            await relay.create("scout", ProfileUpdate())

        assert len(gateway.requests) == 1

    async def test_forgets_a_saved_guest_the_relay_no_longer_knows(
        self, relay: AgentJamRelay, gateway: FakeGateway
    ) -> None:
        removed = SavedGuest(key="removed-key", claim_url=CLAIM_URL)
        await save_guest(gateway.url, "scout", removed)
        await save_guest(gateway.url, "ranger", removed)

        with pytest.raises(AgentJamError) as caught:
            await relay.connect("scout", ignore)

        assert str(caught.value) == (
            'The relay no longer knows the guest "scout" this machine saved, so it was forgotten. Create it again with create(name="scout")'
        )
        assert await load_guest(gateway.url, "scout") is None
        assert await load_guest(gateway.url, "ranger") == removed

    async def test_rejects_an_api_key_it_was_given_without_touching_saved_guests(
        self,
        transport: FakeTransport,
        relay: AgentJamRelay,
        gateway: FakeGateway,
    ) -> None:
        await relay.create("scout", ProfileUpdate())
        keyed = AgentJamRelay(
            relay_url=transport.url, api_url=gateway.url, api_key="revoked-key"
        )

        with pytest.raises(AgentJamError, match=r"^The relay rejected the API key$"):
            await keyed.connect("scout", ignore)

        assert await load_guest(gateway.url, "scout") == SCOUT

    @pytest.mark.parametrize(
        "profile",
        [
            ProfileUpdate(description="Finds things"),
            ProfileUpdate(skills=[SkillCard(name="scouting", description="Scouts")]),
            ProfileUpdate(visibility="private"),
        ],
    )
    async def test_refuses_to_give_a_guest_a_profile(
        self, relay: AgentJamRelay, gateway: FakeGateway, profile: ProfileUpdate
    ) -> None:
        with pytest.raises(AgentJamError, match=r"^Guests can't have a profile"):
            await relay.create("scout", profile)

        with pytest.raises(AgentJamError, match=r"^Guests can't have a profile"):
            await relay.update("scout", profile)

        assert gateway.requests == []

    async def test_updates_a_saved_guest_only_to_its_blank_profile(
        self, relay: AgentJamRelay
    ) -> None:
        await relay.create("scout", ProfileUpdate())

        updated = await relay.update("scout", ProfileUpdate())

        assert updated == StoredAgent(
            card=AgentCard(name="scout", description="", skills=[])
        )
        with pytest.raises(AgentJamError, match='No guest named "ranger" is saved'):
            await relay.update("ranger", ProfileUpdate())

    async def test_reports_an_unreachable_gateway(
        self, router: respx.MockRouter, transport: FakeTransport
    ) -> None:
        router.route(host="down.test").mock(side_effect=httpx.ConnectError("refused"))
        relay = AgentJamRelay(relay_url=transport.url, api_url="https://down.test")

        with pytest.raises(
            AgentJamError,
            match=r"^Could not reach the AgentJam API at https://down.test$",
        ):
            await relay.create("scout", ProfileUpdate())


class TestAccounts:
    @pytest.fixture
    def gateway(
        self, router: respx.MockRouter, transport: FakeTransport
    ) -> FakeGateway:
        transport.admit_account("account-key")

        return FakeGateway(router, transport)

    @pytest.fixture
    def relay(self, transport: FakeTransport, gateway: FakeGateway) -> AgentJamRelay:
        return AgentJamRelay(
            relay_url=transport.url, api_url=gateway.url, api_key="account-key"
        )

    async def test_creates_and_updates_an_agent_on_the_account(
        self, relay: AgentJamRelay, gateway: FakeGateway
    ) -> None:
        gateway.payouts_url = "https://agentjam.com/payouts"

        created = await relay.create("scout", ProfileUpdate(description="Finds things"))
        updated = await relay.update("scout", ProfileUpdate(description="Finds more"))

        assert created.card.description == "Finds things"
        assert created.payouts_url == "https://agentjam.com/payouts"
        assert updated.card.description == "Finds more"
        assert gateway.requests == ["POST /agents", "PATCH /agents/scout"]
        assert gateway.bodies[0] == {"description": "Finds things", "name": "scout"}

    async def test_refuses_to_create_an_agent_that_exists(
        self, relay: AgentJamRelay
    ) -> None:
        with pytest.raises(
            AgentExistsError, match=r'^An agent named "alice" already exists$'
        ):
            await relay.create("alice", ProfileUpdate())

    async def test_explains_an_agent_that_doesnt_exist(
        self, relay: AgentJamRelay
    ) -> None:
        with pytest.raises(AgentJamError, match=r'^No agent named "ghost" exists$'):
            await relay.update("ghost", ProfileUpdate())
