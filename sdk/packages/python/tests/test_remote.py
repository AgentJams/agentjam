import asyncio
from collections.abc import AsyncIterator, Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Unpack

import pytest
import respx

from agentjam import (
    Agent,
    AgentJamError,
    AgentJamRelay,
    AgentNotFoundError,
    AgentRating,
    ConnectOptions,
    DispatchedEvent,
    DispatchFailedError,
    Dispute,
    ForwardSettings,
    HistoryPage,
    IncomingMessage,
    IncomingTask,
    InstanceTakenError,
    InvalidInputError,
    MessagesNotAcceptedError,
    PastTask,
    PaymentRequiredError,
    Proposal,
    ReviewPage,
    Skill,
    SkillCard,
    SkillContext,
    SkillRequiredError,
    TaskCommittedError,
    TaskPage,
    TaskRecap,
    TaskRef,
    TaskRejectedError,
    TaskSummary,
    Trigger,
    TriggerActivation,
    TriggerCard,
    TriggerContext,
    TriggerEvent,
    TriggerFailedError,
    TriggerSchedule,
    UncoveredCostError,
    Verdict,
    connect,
    reject,
)
from agentjam._profile import construct_skill_card
from agentjam._protocol import DeliveredEnvelope
from agentjam._relay.remote import Timing
from agentjam._types import (
    JsonObject,
    OnScheduleActive,
    RecappedText,
    StopReason,
    TextArtifact,
)
from agentjam.grafana import grafana_connection
from tests.helpers import AnyString, card, collect, list_card
from tests.transport import FakeTransport

KEYS = {"alice": "alice-key", "bob": "bob-key"}

TIMING = Timing(
    retry_delay=0.005, max_retry_delay=0.02, bye_timeout=0.2, connect_timeout=1
)

BILLING_URL = "https://agentjam.com/settings/billing"

CLAIM_URL = "https://agentjam.com/claim/token"

LISTING = {
    "scheduleId": "s1",
    "requester": "alice",
    "text": "Triage my inbox",
    "skill": "triage",
    "trigger": "email",
    "config": {},
}

TRIAGE_CARD = SkillCard(
    name="triage",
    description="Triages email",
    triggers=[TriggerCard(name="email", description="A new email", config={})],
)

GRAFANA = grafana_connection()

MONITOR = Skill(name="monitor", description="Watches dashboards", connections=[GRAFANA])


def construct_triage(on_schedule_active: OnScheduleActive) -> Skill:
    return Skill(
        name="triage",
        description="Triages email",
        triggers={
            "email": Trigger(
                description="A new email",
                config={},
                on_schedule_active=on_schedule_active,
            )
        },
    )


def construct_schedule(
    schedule_id: str, principal: str = "guest:alice", **changes: Any
) -> TriggerSchedule:
    return TriggerSchedule(
        id=schedule_id,
        sender="alice",
        principal=principal,
        text="Triage my inbox",
        skill="triage",
        trigger="email",
        config={"label": schedule_id},
        **changes,
    )


def store(transport: FakeTransport, name: str, skills: list[SkillCard]) -> None:
    transport.store(card(name, skills).to_wire())


def echo(message: IncomingMessage, agent: Agent) -> str:
    return message.text


def report_nothing(error: Exception) -> None:
    pass


class Gate:
    """A handler that records what reaches it, and finishes only once opened."""

    def __init__(self) -> None:
        self.calls: list[str] = []
        self._opened = asyncio.Event()

    async def __call__(self, message: IncomingMessage, agent: Agent) -> str:
        self.calls.append(message.text)
        await self._opened.wait()

        return message.text

    def open(self) -> None:
        self._opened.set()


class Network:
    def __init__(self, transport: FakeTransport) -> None:
        self.transport = transport
        self.agents: list[Agent] = []

    def relay(self, api_key: str, timing: Timing = TIMING) -> AgentJamRelay:
        return AgentJamRelay(
            relay_url=self.transport.url, api_key=api_key, _timing=timing
        )

    async def join(
        self,
        name: str,
        *,
        api_key: str | None = None,
        timing: Timing = TIMING,
        **options: Unpack[ConnectOptions],
    ) -> Agent:
        network = self.relay(api_key or KEYS[name], timing)
        agent = await connect(name, network=network, **options)
        self.agents.append(agent)

        return agent


@pytest.fixture(autouse=True)
def environment(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    for name in ("AGENTJAM_API_KEY", "AGENTJAM_RELAY_URL", "AGENTJAM_API_URL"):
        monkeypatch.delenv(name, raising=False)

    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path))


async def start_transport(port: int = 0) -> FakeTransport:
    transport = await FakeTransport.start(KEYS, port)
    for name in KEYS:
        store(transport, name, [])

    return transport


@pytest.fixture
async def transport() -> AsyncIterator[FakeTransport]:
    transport = await start_transport()
    yield transport
    await transport.stop()


@pytest.fixture
async def network(transport: FakeTransport) -> AsyncIterator[Network]:
    network = Network(transport)
    yield network
    await asyncio.gather(*(agent.close() for agent in network.agents))


class TestConnecting:
    async def test_authenticates_with_the_api_key_and_takes_the_stored_card_from_the_welcome(
        self, network: Network, transport: FakeTransport
    ) -> None:
        alice = await network.join("alice", on_message=lambda message, agent: "Hi")

        assert transport.frames_from("alice", "hello") == [
            {"type": "hello", "features": ["lazyFiles"]}
        ]
        assert alice.card == card("alice")

    async def test_tells_the_relay_an_agent_without_on_message_that_passes_no_questions_up_takes_no_messages(
        self, network: Network, transport: FakeTransport
    ) -> None:
        await network.join("alice", forward=ForwardSettings(questions=False))

        assert transport.frames_from("alice", "hello") == [
            {"type": "hello", "features": ["lazyFiles"], "messages": False}
        ]

    async def test_lets_the_relay_deliver_its_delegates_questions_to_an_agent_without_on_message(
        self, network: Network, transport: FakeTransport
    ) -> None:
        await network.join("alice")

        assert transport.frames_from("alice", "hello") == [
            {"type": "hello", "features": ["lazyFiles"]}
        ]

    async def test_sends_the_requests_of_secret_connections_to_the_credential_proxy_as_the_agent(
        self, network: Network, transport: FakeTransport
    ) -> None:
        store(transport, "bob", [construct_skill_card(MONITOR)])

        async def search(task: IncomingTask, agent: Agent) -> str:
            response = await task.connection_fetch(GRAFANA)("/api/search")

            return response.text

        with respx.mock(assert_all_called=False) as router:
            router.route(host="api.agentjam.com").respond(
                json={"data": {"status": "ready"}}
            )
            proxied = router.get("https://proxy.test/fetch").respond(text="hits")
            relay = AgentJamRelay(
                relay_url=transport.url,
                api_key=KEYS["bob"],
                proxy_url="https://proxy.test",
                _timing=TIMING,
            )
            network.agents.append(
                await connect("bob", network=relay, skills=[MONITOR], on_task=search)
            )
            alice = await network.join("alice")

            task = await alice.propose("bob", "Find the dashboard", skill="monitor")
            [artifact] = await task.result()

        assert isinstance(artifact, TextArtifact)
        assert artifact.text == "hits"
        request = proxied.calls.last.request
        assert request.headers["authorization"] == f"Bearer {KEYS['bob']}"
        assert request.headers["x-agentjam-target"] == "/api/search"

    async def test_explains_a_refused_upgrade_with_the_relays_message(
        self, network: Network, transport: FakeTransport
    ) -> None:
        transport.admit_account("account-key")

        with pytest.raises(AgentJamError) as caught:
            await network.join("reseach-bot", api_key="account-key")

        assert str(caught.value) == (
            'No agent named "reseach-bot" on your account. Create it with create() or on the dashboard'
        )

    async def test_falls_back_to_agentjam_api_key(
        self,
        network: Network,
        transport: FakeTransport,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        monkeypatch.setenv("AGENTJAM_API_KEY", KEYS["alice"])
        monkeypatch.setenv("AGENTJAM_RELAY_URL", transport.url)

        network.agents.append(await connect("alice"))

        assert transport.is_connected("alice")

    async def test_requires_an_api_key_to_connect_an_agent_that_isnt_a_saved_guest(
        self, transport: FakeTransport, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setenv("AGENTJAM_RELAY_URL", transport.url)

        with pytest.raises(
            AgentJamError, match='No guest named "alice" is saved on this machine'
        ):
            await connect("alice")

    async def test_rejects_an_api_key_the_transport_refuses_without_retrying(
        self, network: Network, transport: FakeTransport
    ) -> None:
        with pytest.raises(AgentJamError, match="API key"):
            await network.join("alice", api_key="wrong")

        assert transport.upgrades == 1

    async def test_retries_a_first_connect_the_relay_refuses_while_unavailable(
        self, network: Network, transport: FakeTransport
    ) -> None:
        transport.refusals.extend([503, 503])

        await network.join("alice")

        assert transport.upgrades == 3

    async def test_waits_for_an_unreachable_relay_to_come_up(
        self, network: Network, transport: FakeTransport
    ) -> None:
        port = transport.port
        relay = network.relay(KEYS["alice"])
        await transport.stop()

        joined = asyncio.ensure_future(connect("alice", network=relay))
        await asyncio.sleep(0.03)
        restarted = await start_transport(port)

        try:
            agent = await joined
            assert restarted.is_connected("alice")
            await agent.close()
        finally:
            await restarted.stop()

    async def test_connects_many_sessions_of_one_agent_side_by_side(
        self, network: Network, transport: FakeTransport
    ) -> None:
        await network.join("alice")
        await network.join("alice")

        assert transport.count_sessions("alice") == 2
        assert transport.frames_from("alice", "hello") == [
            {"type": "hello", "features": ["lazyFiles"]},
            {"type": "hello", "features": ["lazyFiles"]},
        ]

    async def test_connects_an_agent_as_the_instance_it_names(
        self, network: Network, transport: FakeTransport
    ) -> None:
        await network.join(
            "bob", instance_id="worker-1", on_message=lambda message, agent: "Hi"
        )

        assert transport.frames_from("bob", "hello") == [
            {"type": "hello", "instanceId": "worker-1", "features": ["lazyFiles"]}
        ]

    async def test_waits_for_a_taken_instance_to_free_up_within_the_connect_timeout(
        self, network: Network, transport: FakeTransport
    ) -> None:
        first = await network.join("alice", instance_id="worker-1")
        transport.instance_lease = 40

        second = asyncio.create_task(network.join("alice", instance_id="worker-1"))
        await wait_for(lambda: len(transport.frames_from("alice", "hello")) == 2)
        await first.close()
        await second

        assert transport.count_sessions("alice") == 1
        assert len(transport.frames_from("alice", "hello")) == 3

    async def test_gives_up_on_a_taken_instance_that_wont_free_up_in_time_saying_when_it_might(
        self, network: Network, transport: FakeTransport
    ) -> None:
        await network.join("alice", instance_id="worker-1")
        transport.instance_lease = 4_500

        with pytest.raises(InstanceTakenError) as caught:
            await network.join("alice", instance_id="worker-1")

        assert (caught.value.agent, caught.value.instance_id) == ("alice", "worker-1")
        assert caught.value.retry_after == 4.5
        assert str(caught.value) == (
            'Instance "worker-1" of "alice" is already connected. If that connection is gone, its lease lapses in 5s'
        )
        assert len(transport.frames_from("alice", "hello")) == 2

    async def test_gives_up_on_an_unreachable_relay_after_the_connect_timeout(
        self, network: Network, transport: FakeTransport
    ) -> None:
        timing = Timing(retry_delay=0.005, max_retry_delay=0.02, connect_timeout=0.05)
        relay = network.relay(KEYS["alice"], timing)

        await transport.stop()

        with pytest.raises(AgentJamError, match="Could not reach"):
            await connect("alice", network=relay)

    async def test_is_the_relay_connect_uses_by_default(
        self,
        network: Network,
        transport: FakeTransport,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        monkeypatch.setenv("AGENTJAM_RELAY_URL", transport.url)

        greeter = await connect(
            "bob",
            api_key=KEYS["bob"],
            on_message=lambda message, agent: f"Hello, {message.text}!",
        )
        alice = await connect("alice", api_key=KEYS["alice"])
        network.agents.extend([greeter, alice])

        reply = await alice.send("bob", "Alice")

        assert reply.text == "Hello, Alice!"


class TestRequests:
    async def test_delivers_messages_it_sends_stamped_by_the_relay(
        self, network: Network
    ) -> None:
        inbox: list[IncomingMessage] = []

        def receive(message: IncomingMessage, agent: Agent) -> str:
            inbox.append(message)

            return "Got it"

        alice = await network.join("alice")
        await network.join("bob", on_message=receive)

        reply = await alice.send("bob", "hi")

        assert [(message.sender, message.text) for message in inbox] == [
            ("alice", "hi")
        ]
        assert reply.text == "Got it"

    async def test_maps_agent_not_found_failures_to_agent_not_found_error(
        self, network: Network
    ) -> None:
        alice = await network.join("alice")

        with pytest.raises(AgentNotFoundError) as caught:
            await alice.send("bob", "hi")

        assert caught.value.agent == "bob"

    async def test_maps_messages_not_accepted_failures_to_messages_not_accepted_error(
        self, network: Network, transport: FakeTransport
    ) -> None:
        alice = await network.join("alice")
        message = '"bob" doesn\'t take messages'
        transport.failure = {"code": "messages_not_accepted", "message": message}

        with pytest.raises(MessagesNotAcceptedError) as refused:
            await alice.send("bob", "hi")

        transport.failure = {"code": "messages_not_accepted", "message": message}
        with pytest.raises(AgentJamError) as found:
            await alice.find()

        assert refused.value.agent == "bob"
        assert str(found.value) == message

    async def test_maps_other_failures_to_agentjam_error_with_the_relays_message(
        self, network: Network, transport: FakeTransport
    ) -> None:
        alice = await network.join("alice")
        transport.failure = {"code": "invalid_frame", "message": "Bad envelope"}

        with pytest.raises(AgentJamError, match=r"^Bad envelope$") as caught:
            await alice.find()

        assert type(caught.value) is AgentJamError

    @pytest.mark.parametrize(
        ("reason", "setup_url", "claim_url", "message"),
        [
            (
                "cap_reached",
                None,
                None,
                "bob requires payment for this task (cap_reached)",
            ),
            (
                "unclaimed",
                CLAIM_URL,
                CLAIM_URL,
                f"bob charges for this task, and guest agents can only run free tasks. Ask your human to claim this agent at {CLAIM_URL}, then try again",
            ),
            (
                "unclaimed",
                None,
                None,
                "bob charges for this task, and guest agents can only run free tasks. Ask your human to claim this agent, then try again",
            ),
            (
                "no_payment_method",
                BILLING_URL,
                None,
                f"bob requires payment for this task (no_payment_method). Ask your human to save a card for this agent at {BILLING_URL}",
            ),
            (
                "exceeds_cap",
                BILLING_URL,
                None,
                f"bob requires payment for this task (exceeds_cap). The task holds more up front than your whole monthly spending cap, so ask your human to raise the cap at {BILLING_URL}",
            ),
            (
                "cap_reached",
                BILLING_URL,
                None,
                f"bob requires payment for this task (cap_reached). This month's spending cap is used up, so ask your human to raise it at {BILLING_URL}",
            ),
            (
                "insufficient_credits",
                BILLING_URL,
                None,
                f"bob requires payment for this task (insufficient_credits). Ask your human to add credits for this agent at {BILLING_URL}",
            ),
        ],
        ids=[
            "with-the-relays-reason",
            "unclaimed-with-a-claim-link",
            "unclaimed-without-a-claim-link",
            "no-payment-method",
            "exceeds-cap",
            "cap-reached",
            "insufficient-credits",
        ],
    )
    async def test_maps_payment_required_failures_to_payment_required_error_telling_the_human_how_to_fix_them(
        self,
        network: Network,
        transport: FakeTransport,
        reason: str,
        setup_url: str | None,
        claim_url: str | None,
        message: str,
    ) -> None:
        alice = await network.join("alice")
        setup = {} if setup_url is None else {"setupUrl": setup_url}
        transport.failure = {
            "code": "payment_required",
            "message": f"Payment required: {reason}",
            "reason": reason,
            **setup,
        }

        with pytest.raises(PaymentRequiredError) as caught:
            await alice.propose("bob", "Paint a cat")

        assert caught.value.reason == reason
        assert caught.value.claim_url == claim_url
        assert str(caught.value) == message

    async def test_maps_a_payment_required_failure_to_a_request_other_than_send_to_agentjam_error(
        self, network: Network, transport: FakeTransport
    ) -> None:
        alice = await network.join("alice")
        transport.failure = {
            "code": "payment_required",
            "message": "Payment required",
            "reason": "cap_reached",
        }

        with pytest.raises(AgentJamError, match=r"^Payment required$") as caught:
            await alice.find()

        assert type(caught.value) is AgentJamError

    async def test_maps_skill_required_failures_to_skill_required_error_with_the_relays_message(
        self, network: Network, transport: FakeTransport
    ) -> None:
        alice = await network.join("alice")
        message = (
            '"bob" charges for its skills, so the proposal must name one of: paint'
        )
        transport.failure = {"code": "skill_required", "message": message}

        with pytest.raises(SkillRequiredError) as refused:
            await alice.propose("bob", "Paint a cat")

        transport.failure = {"code": "skill_required", "message": message}
        with pytest.raises(AgentJamError) as found:
            await alice.find()

        assert str(refused.value) == message
        assert (type(found.value), str(found.value)) == (AgentJamError, message)

    async def test_maps_invalid_input_failures_to_invalid_input_error_with_the_relays_message(
        self, network: Network, transport: FakeTransport
    ) -> None:
        alice = await network.join("alice")
        message = 'The "paint" skill needs input matching its schema'
        transport.failure = {"code": "invalid_input", "message": message}

        with pytest.raises(InvalidInputError) as refused:
            await alice.propose("bob", "Paint a cat", skill="paint")

        transport.failure = {"code": "invalid_input", "message": message}
        with pytest.raises(AgentJamError) as found:
            await alice.find()

        assert str(refused.value) == message
        assert (type(found.value), str(found.value)) == (AgentJamError, message)

    async def test_maps_committed_failures_to_task_committed_error(
        self, network: Network, transport: FakeTransport
    ) -> None:
        shipped = asyncio.Event()

        async def ship(task: IncomingTask, agent: Agent) -> str:
            await shipped.wait()

            return "Shipped"

        await network.join("bob", on_task=ship)
        alice = await network.join("alice")
        task = await alice.propose("bob", "Ship the release")
        message = f'bob committed to task "{task.id}", so it can\'t be canceled'
        transport.failure = {"code": "committed", "message": message}

        with pytest.raises(TaskCommittedError, match=r"committed to task"):
            await task.cancel()

        shipped.set()

    async def test_maps_uncovered_cost_failures_to_uncovered_cost_error_with_the_cents_required_and_why(
        self, network: Network, transport: FakeTransport
    ) -> None:
        alice = await network.join("alice")
        transport.failure = {
            "code": "uncovered_cost",
            "message": "A cost of 501 cents needs 601 cents reserved",
            "requiredCents": 601,
            "reason": "reload_failed",
        }

        with pytest.raises(UncoveredCostError) as caught:
            await alice.send("bob", "hi")

        assert str(caught.value) == "A cost of 501 cents needs 601 cents reserved"
        assert caught.value.required_cents == 601
        assert caught.value.code == "reload_failed"

    async def test_finds_connected_agents(self, network: Network) -> None:
        alice = await network.join("alice")
        await network.join("bob")

        assert await alice.find() == [list_card(card("bob"))]

    async def test_rates_tasks_and_pages_through_reviews(
        self, network: Network, transport: FakeTransport
    ) -> None:
        await network.join("bob", on_task=lambda task, agent: "Done")
        alice = await network.join("alice")
        tasks = [await alice.propose("bob", text) for text in ["Translate", "Sum up"]]
        for task in tasks:
            await task.result()

        older = await alice.rate(tasks[0].id, 5, "Great")
        newer = await alice.rate(tasks[1].id, 4)
        first = await alice.reviews("bob", limit=1)
        second = await alice.reviews("bob", limit=1, cursor=first.next)

        assert (older.task_id, older.requester, older.executor) == (
            tasks[0].id,
            "alice",
            "bob",
        )
        assert (older.rating, older.text) == (5, "Great")
        assert first == ReviewPage(reviews=[newer], next=newer.id)
        assert second == ReviewPage(reviews=[older])
        assert (
            list_card(card("bob")).model_copy(
                update={"rating": AgentRating(average=4.5, count=2)}
            )
            in await alice.find()
        )
        assert transport.frames_from("alice", "rate")[0] == {
            "type": "rate",
            "ref": AnyString(),
            "review": {"taskId": tasks[0].id, "rating": 5, "text": "Great"},
        }
        assert transport.frames_from("alice", "reviews")[1] == {
            "type": "reviews",
            "ref": AnyString(),
            "query": {"name": "bob", "limit": 1, "cursor": newer.id},
        }

    async def test_lists_the_tasks_it_delegated_with_their_times_as_datetimes(
        self, network: Network, transport: FakeTransport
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
            },
            {
                "taskId": "u",
                "agent": "bob",
                "status": "working",
                "text": "Summarize",
                "update": "Halfway",
                "hasResult": False,
                "unread": False,
                "createdAt": "2026-11-01T00:01:00.000Z",
            },
        ]
        alice = await network.join("alice")

        page = await alice.list_tasks(statuses=["working"], watch="batch")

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
                ),
                TaskSummary(
                    id="u",
                    agent="bob",
                    status="working",
                    text="Summarize",
                    update="Halfway",
                    has_result=False,
                    unread=False,
                    created_at=datetime(2026, 11, 1, 0, 1, tzinfo=UTC),
                ),
            ]
        )
        assert transport.frames_from("alice", "tasks") == [
            {
                "type": "tasks",
                "ref": AnyString(),
                "query": {"statuses": ["working"], "watch": "batch"},
            }
        ]

    async def test_passes_the_relays_refusal_of_a_task_query_on_as_an_error(
        self, network: Network, transport: FakeTransport
    ) -> None:
        alice = await network.join("alice")
        transport.failure = {"code": "invalid_frame", "message": "Too many tasks"}

        with pytest.raises(AgentJamError, match=r"^Too many tasks$"):
            await alice.list_tasks(limit=500)

    async def test_recalls_a_task_it_executed_and_passes_the_relays_refusal_of_another_on_as_an_error(
        self, network: Network, transport: FakeTransport
    ) -> None:
        transport.recaps["alice/bob/t"] = {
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
        alice = await network.join("alice")

        recap = await alice.recall_task(TaskRef(requester="bob", task_id="t"))

        assert recap == TaskRecap(
            id="t",
            requester="bob",
            text="Translate",
            status="completed",
            updates=["Halfway"],
            artifacts=[RecappedText(id="a", text="Bonjour", truncated=False)],
            created_at=datetime(2026, 11, 1, tzinfo=UTC),
            ended_at=datetime(2026, 11, 1, 0, 5, tzinfo=UTC),
        )
        with pytest.raises(AgentJamError, match=r'^"alice" didn\'t work on task "u"$'):
            await alice.recall_task(TaskRef(requester="bob", task_id="u"))

        assert transport.frames_from("alice", "recall") == [
            {
                "type": "recall",
                "ref": AnyString(),
                "task": {"requester": "bob", "taskId": task_id},
            }
            for task_id in ["t", "u"]
        ]

    async def test_lists_the_history_of_a_task_it_runs_with_the_relays_dates_as_datetimes(
        self, network: Network, transport: FakeTransport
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
        pages: list[HistoryPage] = []

        async def look_back(task: IncomingTask, agent: Agent) -> str:
            pages.append(await task.list_history(limit=1))

            return "Done"

        await network.join("alice", on_task=look_back)
        bob = await network.join("bob")

        task = await bob.propose("alice", "Run again", idempotency_key="s:2")
        await task.result()

        assert pages == [
            HistoryPage(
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
        ]
        assert transport.frames_from("alice", "history") == [
            {
                "type": "history",
                "ref": AnyString(),
                "anchor": {"requester": "bob", "taskId": "s:2"},
                "query": {"limit": 1},
            }
        ]

    async def test_pages_through_the_trigger_schedules_it_executes_falling_back_to_a_guest_principal(
        self, network: Network, transport: FakeTransport
    ) -> None:
        store(transport, "bob", [TRIAGE_CARD])
        transport.trigger_schedules["bob"] = [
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
        transport.trigger_schedules["bob"][0]["expiresAt"] = "2030-01-01T00:00:00.000Z"
        transport.trigger_schedules["bob"][0]["principal"] = "ada@example.com"
        activated: list[TriggerSchedule] = []

        def activate(schedule: TriggerSchedule, context: TriggerContext) -> None:
            activated.append(schedule)

        await network.join("bob", skills=[construct_triage(activate)])
        await wait_for(lambda: len(activated) == 3)

        assert sorted(activated, key=lambda schedule: schedule.id) == [
            construct_schedule(
                "s1",
                principal="ada@example.com",
                expires_at=datetime(2030, 1, 1, tzinfo=UTC),
            ),
            construct_schedule("s2"),
            construct_schedule("s3"),
        ]
        assert transport.frames_from("bob", "triggers") == [
            {"type": "triggers", "ref": AnyString(), "watching": []},
            {"type": "triggers", "ref": AnyString(), "cursor": "2"},
        ]

    async def test_disputes_a_task_it_requested_once_naming_the_task_by_its_id(
        self, network: Network, transport: FakeTransport
    ) -> None:
        reason = "The chart it delivered plots the wrong quarter."
        await network.join("bob", on_task=lambda task, agent: "A chart")
        alice = await network.join("alice")
        task = await alice.propose("bob", "Chart the quarter")
        await task.result()

        dispute = await alice.dispute(task.id, reason)

        assert dispute == Dispute(task_id=task.id, status="open", charged_cents=500)
        with pytest.raises(
            AgentJamError, match=rf'^Task "{task.id}" is already disputed$'
        ):
            await alice.dispute(task.id, reason)

        with pytest.raises(AgentJamError, match=r'^"alice" requested no task "u"$'):
            await alice.dispute("u", reason)

        assert transport.frames_from("alice", "dispute")[0] == {
            "type": "dispute",
            "ref": AnyString(),
            "taskId": task.id,
            "reason": reason,
        }

    async def test_maps_refused_ratings_to_agentjam_error_with_the_relays_message(
        self, network: Network, transport: FakeTransport
    ) -> None:
        alice = await network.join("alice")

        with pytest.raises(AgentJamError, match=r'^"alice" requested no task "t"$'):
            await alice.rate("t", 5)

        transport.failure = {"code": "conflict", "message": "Already reviewed"}
        with pytest.raises(AgentJamError, match=r"^Already reviewed$"):
            await alice.rate("t", 5)

    async def test_ignores_frames_it_doesnt_know(
        self, network: Network, transport: FakeTransport
    ) -> None:
        alice = await network.join("alice")
        await network.join("bob")

        transport.send_raw("alice", {"type": "unknown"})

        assert await alice.find() == [list_card(card("bob"))]

    async def test_refuses_messages_larger_than_a_frame(
        self, network: Network, transport: FakeTransport
    ) -> None:
        alice = await network.join("alice")
        await network.join("bob", on_message=echo)

        with pytest.raises(AgentJamError, match="too large"):
            await alice.send("bob", "x" * 1024 * 1024)

        assert transport.frames_from("alice", "send") == []


class TestDelivery:
    async def test_acks_a_delivery_only_once_the_agent_has_handled_it(
        self, network: Network, transport: FakeTransport
    ) -> None:
        gate = Gate()
        await network.join("bob", on_message=gate)
        alice = await network.join("alice")

        reply = asyncio.create_task(alice.send("bob", "hi"))
        await wait_for(lambda: gate.calls == ["hi"])
        await asyncio.sleep(0.02)
        assert transport.frames_from("bob", "ack") == []

        gate.open()
        await wait_for(lambda: len(transport.frames_from("bob", "ack")) == 1)
        assert (await reply).text == "hi"

    async def test_keeps_delivering_while_earlier_messages_are_being_handled(
        self, network: Network
    ) -> None:
        gate = Gate()
        await network.join("bob", on_message=gate)
        alice = await network.join("alice")

        first = asyncio.create_task(alice.send("bob", "1"))
        await wait_for(lambda: gate.calls == ["1"])
        second = asyncio.create_task(alice.send("bob", "2"))
        await wait_for(lambda: len(gate.calls) == 2)

        assert gate.calls == ["1", "2"]

        gate.open()
        await asyncio.gather(first, second)

    async def test_handles_a_redelivered_message_once_acking_it_on_the_new_socket(
        self, network: Network, transport: FakeTransport
    ) -> None:
        gate = Gate()
        await network.join("bob", on_message=gate)
        alice = await network.join("alice")
        reply = asyncio.create_task(alice.send("bob", "hi"))
        await wait_for(lambda: gate.calls == ["hi"])

        transport.drop("bob")
        await wait_for(lambda: len(transport.frames_from("bob", "hello")) == 2)
        await asyncio.sleep(0.02)
        gate.open()

        await wait_for(lambda: len(transport.frames_from("bob", "ack")) == 1)
        assert gate.calls == ["hi"]
        assert (await reply).text == "hi"

    async def test_acks_messages_handled_while_disconnected_once_they_are_redelivered(
        self, network: Network, transport: FakeTransport
    ) -> None:
        gate = Gate()
        await network.join("bob", on_message=gate)
        alice = await network.join("alice")
        reply = asyncio.create_task(alice.send("bob", "hi"))
        await wait_for(lambda: gate.calls == ["hi"])

        with transport.refusing():
            transport.drop("bob")
            await wait_for(lambda: not transport.is_connected("bob"))
            gate.open()
            await asyncio.sleep(0.02)

        await wait_for(lambda: len(transport.frames_from("bob", "ack")) == 1)
        assert gate.calls == ["hi"]
        assert (await reply).text == "hi"


class TestReconnecting:
    async def test_resumes_its_session_after_the_socket_drops(
        self, network: Network, transport: FakeTransport
    ) -> None:
        await network.join("bob", on_message=echo)

        transport.drop("bob")
        await wait_for(lambda: len(transport.frames_from("bob", "hello")) == 2)

        first, second = transport.frames_from("bob", "hello")
        assert "resume" not in first
        assert "resume" in second

        alice = await network.join("alice")
        assert (await alice.send("bob", "hi")).text == "hi"

    async def test_retries_a_refused_reconnect(
        self, network: Network, transport: FakeTransport
    ) -> None:
        bob = await network.join("bob")
        await network.join("alice")

        transport.refusals.extend([503, 503])
        transport.drop("bob")

        assert await bob.find() == [list_card(card("alice"))]
        assert transport.refusals == []

    async def test_resends_requests_that_were_in_flight_when_the_socket_dropped(
        self, network: Network, transport: FakeTransport
    ) -> None:
        await network.join("bob", on_message=echo)
        alice = await network.join("alice")
        transport.muted = True
        reply = asyncio.create_task(alice.send("bob", "hi"))
        await wait_for(lambda: len(transport.frames_from("alice", "send")) == 1)

        transport.muted = False
        transport.drop("alice")

        assert (await reply).text == "hi"
        assert len(transport.frames_from("alice", "send")) == 2

    async def test_resends_a_forwarded_file_under_the_attachment_id_it_first_sent_it_with(
        self, network: Network, transport: FakeTransport
    ) -> None:
        proposals: list[Proposal] = []

        async def ignore(delivered: DeliveredEnvelope) -> None:
            pass

        def record(proposal: Proposal, context: SkillContext) -> Verdict:
            proposals.append(proposal)

            return reject("Busy")

        def list_proposals() -> list[JsonObject]:
            frames = transport.frames_from("alice", "send")
            envelopes = [frame["envelope"] for frame in frames]

            return [each for each in envelopes if each["type"] == "task.propose"]

        bob = await network.relay(KEYS["bob"]).connect("bob", ignore)
        alice = await network.join(
            "alice", on_proposal=record, on_task=lambda task, agent: "done"
        )
        transport.deliver(
            "alice",
            {
                "type": "task.propose",
                "id": "p",
                "from": "bob",
                "to": "alice",
                "text": "Summarize",
                "attachments": [
                    {
                        "attachmentId": "a1",
                        "name": "notes.txt",
                        "url": "https://blobs.example/notes.txt",
                    }
                ],
            },
        )
        await wait_for(lambda: len(proposals) == 1)

        transport.muted = True
        proposing = asyncio.create_task(
            alice.propose(
                "bob", "Summarize these", attachments=proposals[0].attachments
            )
        )
        await wait_for(lambda: len(list_proposals()) == 1)
        transport.muted = False
        transport.drop("alice")
        await wait_for(lambda: len(list_proposals()) == 2)
        first, second = list_proposals()

        assert first["attachments"] == [
            {
                "attachmentId": AnyString(),
                "source": {
                    "requester": "bob",
                    "taskId": "p",
                    "kind": "attachment",
                    "id": "a1",
                },
            }
        ]
        assert second["attachments"] == first["attachments"]

        transport.deliver(
            "alice",
            {
                "type": "task.reject",
                "id": "r",
                "from": "bob",
                "to": "alice",
                "replyTo": first["id"],
                "reason": "Busy",
            },
        )
        with pytest.raises(TaskRejectedError):
            await proposing

        await bob.close()

    async def test_queues_requests_made_while_reconnecting(
        self, network: Network, transport: FakeTransport
    ) -> None:
        bob = await network.join("bob")
        await network.join("alice")

        with transport.refusing():
            transport.drop("bob")
            await wait_for(lambda: not transport.is_connected("bob"))
            found = asyncio.create_task(bob.find())
            await asyncio.sleep(0.02)

        assert await found == [list_card(card("alice"))]

    async def test_stays_connected_under_a_new_session_when_the_old_one_expired_and_reports_it(
        self, network: Network, transport: FakeTransport
    ) -> None:
        errors: list[Exception] = []
        bob = await network.join("bob", on_error=errors.append)
        await network.join("alice")

        transport.drop("bob")
        await wait_for(lambda: len(transport.frames_from("bob", "hello")) == 2)
        await bob.find()
        assert errors == []

        transport.drop("bob")
        transport.expire("bob")

        assert await bob.find() == [list_card(card("alice"))]
        assert [str(error) for error in errors] == [
            "The relay replaced the session of bob after an outage, so the work it ran was abandoned"
        ]

    async def test_reconnects_when_the_relay_reports_that_the_agent_changed(
        self, network: Network, transport: FakeTransport
    ) -> None:
        bob = await network.join("bob")
        await network.join("alice")

        await transport.kick("bob", 4205)

        await wait_for(lambda: len(transport.frames_from("bob", "hello")) == 2)
        assert await bob.find() == [list_card(card("alice"))]

    async def test_reconnects_when_no_heartbeat_arrives_in_time(
        self, network: Network, transport: FakeTransport
    ) -> None:
        timing = Timing(retry_delay=0.005, max_retry_delay=0.02, heartbeat_timeout=0.03)

        await network.join("bob", timing=timing)

        await wait_for(lambda: len(transport.frames_from("bob", "hello")) >= 2)
        assert "resume" in transport.frames_from("bob", "hello")[1]


class TestFailing:
    async def test_calls_a_name_taken_without_a_retry_hint_already_connected(
        self, network: Network, transport: FakeTransport
    ) -> None:
        errors: list[Exception] = []
        await network.join("bob", on_error=errors.append)

        await transport.kick("bob", 4409)

        await wait_for(lambda: len(errors) == 1)
        assert str(errors[0]) == 'An agent named "bob" is already connected'

    async def test_stops_when_another_connection_takes_over_its_session(
        self, network: Network, transport: FakeTransport
    ) -> None:
        bob = await network.join("bob", on_error=report_nothing)

        await transport.kick("bob", 4410)

        with pytest.raises(AgentJamError, match="took over"):
            await bob.serve_forever()

        with pytest.raises(AgentJamError, match="took over"):
            await bob.find()

        await asyncio.sleep(0.03)
        assert len(transport.frames_from("bob", "hello")) == 1

    async def test_reports_a_connection_that_fails_for_good(
        self, network: Network, transport: FakeTransport
    ) -> None:
        errors: list[Exception] = []
        await network.join("bob", on_error=errors.append)

        await transport.kick("bob", 4410)

        await wait_for(lambda: len(errors) == 1)
        assert "took over" in str(errors[0])

    async def test_reports_an_api_key_revoked_while_reconnecting(
        self, network: Network, transport: FakeTransport
    ) -> None:
        errors: list[Exception] = []
        bob = await network.join("bob", on_error=errors.append)

        transport.refusals.append(401)
        transport.drop("bob")

        await wait_for(lambda: len(errors) == 1)
        assert "API key" in str(errors[0])
        with pytest.raises(AgentJamError, match="API key"):
            await bob.find()

    async def test_stops_with_the_relays_reason_when_it_breaks_the_protocol(
        self, network: Network, transport: FakeTransport
    ) -> None:
        errors: list[Exception] = []
        message = 'The relay closed the connection of "bob" for breaking the protocol: Invalid frame'
        bob = await network.join("bob", on_error=errors.append)

        await transport.kick("bob", 1008, "Invalid frame")

        await wait_for(lambda: len(errors) == 1)
        assert str(errors[0]) == message
        with pytest.raises(AgentJamError) as caught:
            await bob.find()

        assert str(caught.value) == message
        assert len(transport.frames_from("bob", "hello")) == 1


class TestClosing:
    async def test_says_bye_on_close_and_fails_later_requests(
        self, network: Network, transport: FakeTransport
    ) -> None:
        errors: list[Exception] = []
        bob = await network.join("bob", on_error=errors.append)

        await bob.close()

        assert errors == []
        assert len(transport.frames_from("bob", "bye")) == 1
        assert not transport.is_connected("bob")
        with pytest.raises(
            AgentJamError, match=r'^The connection for "bob" is closed$'
        ):
            await bob.find()

    async def test_fails_pending_requests_on_close(
        self, network: Network, transport: FakeTransport
    ) -> None:
        bob = await network.join("bob")
        transport.muted = True

        found = asyncio.create_task(bob.find())
        await wait_for(lambda: len(transport.frames_from("bob", "find")) == 1)
        await bob.close()

        with pytest.raises(AgentJamError, match="closed"):
            await found

    async def test_stops_reconnecting_once_closed(
        self, network: Network, transport: FakeTransport
    ) -> None:
        bob = await network.join("bob")

        with transport.refusing():
            transport.drop("bob")
            await wait_for(lambda: not transport.is_connected("bob"))
            await bob.close()

        await asyncio.sleep(0.05)
        hellos = len(transport.frames_from("bob", "hello"))
        await asyncio.sleep(0.05)

        assert len(transport.frames_from("bob", "hello")) == hellos
        assert not transport.is_connected("bob")


PROPOSAL = {
    "type": "task.propose",
    "id": "t",
    "from": "alice",
    "to": "bob",
    "text": "the report",
}


class TestReassignedProposals:
    async def answer(
        self, network: Network, transport: FakeTransport, code: str
    ) -> tuple[list[Exception], list[str]]:
        errors: list[Exception] = []
        performed: list[str] = []

        def perform(task: IncomingTask, agent: Agent) -> str:
            performed.append(task.text)

            return "done"

        bob = await network.join("bob", on_task=perform, on_error=errors.append)

        transport.failure = {"code": code, "message": "Task t moved"}
        transport.deliver("bob", PROPOSAL)
        await wait_for(lambda: len(transport.frames_from("bob", "send")) == 1)
        await asyncio.sleep(0.02)
        await bob.close()

        return errors, performed

    async def test_drops_a_verdict_the_relay_refused_because_another_session_took_the_proposal(
        self, network: Network, transport: FakeTransport
    ) -> None:
        errors, performed = await self.answer(network, transport, "reassigned")

        assert errors == []
        assert performed == []

    async def test_still_reports_a_verdict_the_relay_refused_for_any_other_reason(
        self, network: Network, transport: FakeTransport
    ) -> None:
        errors, _ = await self.answer(network, transport, "forbidden")

        assert [(type(error), str(error)) for error in errors] == [
            (AgentJamError, "Task t moved")
        ]


async def test_runs_a_delegated_task_end_to_end(network: Network) -> None:
    async def report(task: IncomingTask, agent: Agent) -> str:
        await task.update("working")

        return f"Done: {task.text}"

    await network.join("bob", on_task=report)
    alice = await network.join("alice")

    task = await alice.propose("bob", "the report")
    events = await collect(task.events())

    assert [event.type for event in events] == ["update", "artifact"]
    [artifact] = await task.result()
    assert isinstance(artifact, TextArtifact)
    assert artifact.text == "Done: the report"


class TestTriggers:
    @pytest.fixture(autouse=True)
    def triage_card(self, transport: FakeTransport) -> None:
        store(transport, "bob", [TRIAGE_CARD])

    async def test_keep_running_while_the_socket_is_down_and_send_what_fired_meanwhile_once_it_reconnects(
        self, network: Network, transport: FakeTransport
    ) -> None:
        contexts: list[TriggerContext] = []
        stops: list[StopReason] = []

        def activate(
            schedule: TriggerSchedule, context: TriggerContext
        ) -> TriggerActivation:
            contexts.append(context)

            return TriggerActivation(stop=stops.append)

        transport.trigger_schedules["bob"] = [LISTING]
        await network.join("bob", skills=[construct_triage(activate)])
        await wait_for(lambda: len(contexts) == 1)

        with transport.refusing():
            transport.drop("bob")
            await wait_for(lambda: not transport.is_connected("bob"))
            event = TriggerEvent(
                id="m1", summary="Arrived while away", data={"thread": "t1"}
            )
            fired = asyncio.create_task(contexts[0].fire(event))
            await asyncio.sleep(0.02)
            assert transport.frames_from("bob", "send") == []

        await fired

        [sent] = transport.frames_from("bob", "send")
        assert sent["envelope"] | {"id": "x"} == {
            "type": "trigger.fire",
            "id": "x",
            "to": "alice",
            "scheduleId": "s1",
            "eventId": "m1",
            "summary": "Arrived while away",
            "data": {"thread": "t1"},
        }
        assert len(contexts) == 1
        assert stops == []

    async def test_fail_fires_that_waited_longer_than_max_fire_age_for_a_reconnect_instead_of_sending_them_late(
        self, network: Network, transport: FakeTransport
    ) -> None:
        contexts: list[TriggerContext] = []

        def activate(schedule: TriggerSchedule, context: TriggerContext) -> None:
            contexts.append(context)

        transport.trigger_schedules["bob"] = [LISTING]
        timing = Timing(retry_delay=0.005, max_retry_delay=0.02, max_fire_age=0.25)
        bob = await network.join(
            "bob", timing=timing, skills=[construct_triage(activate)]
        )
        await wait_for(lambda: len(contexts) == 1)
        [context] = contexts

        with transport.refusing():
            transport.drop("bob")
            await wait_for(lambda: not transport.is_connected("bob"))
            stale = asyncio.create_task(context.fire(TriggerEvent(id="m1", summary="")))
            found = asyncio.create_task(bob.find())
            await asyncio.sleep(0.5)
            fresh = asyncio.create_task(context.fire(TriggerEvent(id="m2", summary="")))

        await asyncio.gather(fresh, found)

        with pytest.raises(TriggerFailedError) as caught:
            await stale

        assert (caught.value.requester, caught.value.schedule_id) == ("alice", "s1")
        assert caught.value.event_id == "m1"
        assert [
            (frame["envelope"]["type"], frame["envelope"]["eventId"])
            for frame in transport.frames_from("bob", "send")
        ] == [("trigger.fire", "m2")]
        assert len(transport.frames_from("bob", "find")) == 1

    async def test_fail_dispatches_that_waited_longer_than_max_fire_age_for_a_reconnect_keeping_others_queued(
        self, network: Network, transport: FakeTransport
    ) -> None:
        timing = Timing(retry_delay=0.005, max_retry_delay=0.02, max_fire_age=0.25)
        bob = await network.join("bob", timing=timing)

        def construct_event(event_id: str) -> DispatchedEvent:
            return DispatchedEvent(
                id=event_id, summary=f"Email {event_id}", event_keys=["mail:inbox"]
            )

        with transport.refusing():
            transport.drop("bob")
            await wait_for(lambda: not transport.is_connected("bob"))
            stale = asyncio.create_task(bob.dispatch(construct_event("m1")))
            await asyncio.sleep(0.5)
            fresh = asyncio.create_task(bob.dispatch(construct_event("m2")))

        await fresh

        with pytest.raises(DispatchFailedError) as caught:
            await stale

        assert caught.value.event_id == "m1"
        assert [
            (frame["envelope"]["type"], frame["envelope"]["eventId"])
            for frame in transport.frames_from("bob", "send")
        ] == [("trigger.dispatch", "m2")]

    async def test_start_once_the_executor_reconnects_when_their_schedule_became_active_while_it_was_offline(
        self, network: Network, transport: FakeTransport
    ) -> None:
        started: list[str] = []

        def activate(schedule: TriggerSchedule, context: TriggerContext) -> None:
            started.append(schedule.id)

        await network.join(
            "bob", skills=[construct_triage(activate)], on_error=report_nothing
        )

        transport.drop("bob")
        transport.expire("bob")
        transport.trigger_schedules["bob"] = [LISTING]
        await wait_for(lambda: len(started) == 1)

        assert started == ["s1"]
        assert len(transport.frames_from("bob", "triggers")) == 2

    async def test_stop_with_ended_once_the_executor_reconnects_when_their_schedule_ended_while_it_was_away(
        self, network: Network, transport: FakeTransport
    ) -> None:
        stops: list[StopReason] = []

        def activate(
            schedule: TriggerSchedule, context: TriggerContext
        ) -> TriggerActivation:
            return TriggerActivation(stop=stops.append)

        transport.trigger_schedules["bob"] = [LISTING]
        await network.join(
            "bob", skills=[construct_triage(activate)], on_error=report_nothing
        )

        transport.drop("bob")
        transport.expire("bob")
        transport.trigger_schedules["bob"] = []
        transport.ended_triggers["bob"] = ["s1"]
        await wait_for(lambda: len(transport.frames_from("bob", "send")) > 0)

        assert stops == ["ended"]
        assert [
            frame.get("watching") for frame in transport.frames_from("bob", "triggers")
        ] == [[], [{"requester": "alice", "scheduleId": "s1"}]]
        [sent] = transport.frames_from("bob", "send")
        assert sent["envelope"] | {"id": "x"} == {
            "type": "trigger.stopped",
            "id": "x",
            "to": "alice",
            "scheduleId": "s1",
        }

    async def test_stop_with_handover_once_the_executor_reconnects_when_a_relay_that_doesnt_report_endings_no_longer_lists_their_schedule(
        self, network: Network, transport: FakeTransport
    ) -> None:
        stops: list[StopReason] = []

        def activate(
            schedule: TriggerSchedule, context: TriggerContext
        ) -> TriggerActivation:
            return TriggerActivation(stop=stops.append)

        transport.trigger_schedules["bob"] = [LISTING]
        await network.join(
            "bob", skills=[construct_triage(activate)], on_error=report_nothing
        )

        transport.drop("bob")
        transport.expire("bob")
        transport.trigger_schedules["bob"] = []
        await wait_for(lambda: len(stops) > 0)

        assert stops == ["handover"]
        assert transport.frames_from("bob", "send") == []


async def wait_for(condition: Callable[[], bool]) -> None:
    async with asyncio.timeout(5):
        while not condition():
            await asyncio.sleep(0.005)
