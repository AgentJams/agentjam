import asyncio
import logging
from collections.abc import AsyncIterator, Iterator
from pathlib import Path

import httpx
import pytest
import respx

from agentjam import (
    AgentCard,
    AgentExistsError,
    AgentJamError,
    AgentJamRelay,
    ProfileUpdate,
    Skill,
    SkillCard,
    StoredAgent,
    connect,
    create,
    update,
)
from agentjam._protocol import DeliveredEnvelope
from agentjam._relay.remote import Timing
from agentjam._types import FlatPrice
from tests.gateway import FakeGateway
from tests.helpers import card, launched
from tests.transport import FakeTransport

ACCOUNT_KEY = "account-key"

TIMING = Timing(retry_delay=0.005, max_retry_delay=0.02, bye_timeout=0.2)

RESEARCH = Skill(
    name="research",
    description="Researches a topic",
    price=FlatPrice(amount_cents=50),
)

RESEARCH_CARD = SkillCard(
    name="research", description="Researches a topic", price=FlatPrice(amount_cents=50)
)

PAYOUTS_URL = "https://agentjam.com/settings/payouts?agent=bob"

PAYOUTS_WARNING = (
    f'"bob" takes only free tasks until your human sets up payouts at {PAYOUTS_URL}'
)


async def ignore(envelope: DeliveredEnvelope) -> None:
    pass


def list_warnings(caplog: pytest.LogCaptureFixture) -> list[str]:
    return [
        record.getMessage()
        for record in caplog.records
        if record.levelno == logging.WARNING
    ]


def store(transport: FakeTransport, agent: AgentCard) -> None:
    transport.store(agent.to_wire())


@pytest.fixture(autouse=True)
def environment(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    for name in ("AGENTJAM_API_KEY", "AGENTJAM_RELAY_URL", "AGENTJAM_API_URL"):
        monkeypatch.delenv(name, raising=False)

    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path))
    caplog.set_level(logging.WARNING, logger="agentjam")


@pytest.fixture
def router() -> Iterator[respx.MockRouter]:
    with respx.mock(assert_all_called=False) as router:
        yield router


@pytest.fixture
async def transport() -> AsyncIterator[FakeTransport]:
    transport = await FakeTransport.start({})
    transport.admit_account(ACCOUNT_KEY)
    yield transport
    await transport.stop()


@pytest.fixture
def gateway(router: respx.MockRouter, transport: FakeTransport) -> FakeGateway:
    return FakeGateway(router, transport)


@pytest.fixture
def relay(transport: FakeTransport, gateway: FakeGateway) -> AgentJamRelay:
    return AgentJamRelay(
        relay_url=transport.url,
        api_url=gateway.url,
        api_key=ACCOUNT_KEY,
        _timing=TIMING,
    )


class TestAgentJamRelay:
    async def test_creates_an_agent_with_its_profile_through_the_api(
        self, relay: AgentJamRelay, gateway: FakeGateway
    ) -> None:
        stored = await relay.create(
            "bob", ProfileUpdate(description="The bob agent", skills=[])
        )

        assert gateway.requests == ["POST /agents"]
        assert gateway.bodies == [
            {"name": "bob", "description": "The bob agent", "skills": []}
        ]
        assert stored == StoredAgent(card=card("bob"))

    async def test_refuses_to_create_an_agent_that_exists(
        self, relay: AgentJamRelay, transport: FakeTransport
    ) -> None:
        store(transport, card("bob"))

        with pytest.raises(
            AgentExistsError, match=r'^An agent named "bob" already exists$'
        ):
            await relay.create("bob", ProfileUpdate())

    async def test_updates_only_the_profile_fields_its_given(
        self, relay: AgentJamRelay, transport: FakeTransport, gateway: FakeGateway
    ) -> None:
        store(transport, card("bob", [RESEARCH_CARD]))

        updated = await relay.update("bob", ProfileUpdate(description="Now faster"))

        assert gateway.requests == ["PATCH /agents/bob"]
        assert gateway.bodies == [{"description": "Now faster"}]
        assert updated == StoredAgent(
            card=AgentCard(name="bob", description="Now faster", skills=[RESEARCH_CARD])
        )

    async def test_passes_on_the_payouts_link_of_an_agent_whose_paid_skills_wait_for_payouts(
        self, relay: AgentJamRelay, gateway: FakeGateway
    ) -> None:
        gateway.payouts_url = PAYOUTS_URL

        created = await relay.create("bob", ProfileUpdate(skills=[RESEARCH_CARD]))
        updated = await relay.update("bob", ProfileUpdate())

        assert created == StoredAgent(
            card=AgentCard(name="bob", description="", skills=[RESEARCH_CARD]),
            payouts_url=PAYOUTS_URL,
        )
        assert updated.payouts_url == PAYOUTS_URL

    async def test_hears_the_payouts_link_from_the_relay_on_connect(
        self, relay: AgentJamRelay, transport: FakeTransport
    ) -> None:
        store(transport, card("bob", [RESEARCH_CARD]))
        transport.await_payouts("bob", PAYOUTS_URL)

        bob = await relay.connect("bob", ignore)

        assert bob.payouts_url == PAYOUTS_URL

        await bob.close()

    async def test_explains_when_the_agent_to_update_doesnt_exist(
        self, relay: AgentJamRelay
    ) -> None:
        with pytest.raises(AgentJamError, match=r'^No agent named "bob" exists$'):
            await relay.update("bob", ProfileUpdate())

    async def test_rejects_a_key_that_isnt_an_accounts(
        self, transport: FakeTransport, gateway: FakeGateway
    ) -> None:
        relay = AgentJamRelay(
            relay_url=transport.url, api_url=gateway.url, api_key="guest-key"
        )

        with pytest.raises(
            AgentJamError, match="Use an API key from your account's settings"
        ):
            await relay.create("bob", ProfileUpdate())

    async def test_connects_any_stored_agent_of_the_account_with_the_stored_card(
        self, relay: AgentJamRelay, transport: FakeTransport, gateway: FakeGateway
    ) -> None:
        store(transport, card("bob"))
        store(transport, card("carol"))

        bob, carol = await asyncio.gather(
            relay.connect("bob", ignore), relay.connect("carol", ignore)
        )

        assert [bob.card, carol.card] == [card("bob"), card("carol")]
        assert gateway.requests == []

        await asyncio.gather(bob.close(), carol.close())

    async def test_connects_an_accounts_agent_without_a_claim_link_or_a_warning(
        self,
        relay: AgentJamRelay,
        transport: FakeTransport,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        store(transport, card("bob"))

        bob = await relay.connect("bob", ignore)

        assert bob.claim_url is None
        assert list_warnings(caplog) == []

        await bob.close()

    async def test_explains_when_the_account_has_no_agent_with_the_name(
        self, relay: AgentJamRelay
    ) -> None:
        with pytest.raises(AgentJamError) as caught:
            await relay.connect("bob", ignore)

        assert str(caught.value) == (
            'No agent named "bob" on your account. Create it with create() or on the dashboard'
        )

    async def test_reports_when_the_api_is_unreachable(
        self, router: respx.MockRouter, transport: FakeTransport
    ) -> None:
        router.route(host="down.test").mock(side_effect=httpx.ConnectError("refused"))
        relay = AgentJamRelay(
            relay_url=transport.url, api_url="https://down.test", api_key=ACCOUNT_KEY
        )

        with pytest.raises(
            AgentJamError,
            match=r"^Could not reach the AgentJam API at https://down.test$",
        ):
            await relay.update("bob", ProfileUpdate())


class TestProfileFunctions:
    async def test_create_an_agent_with_a_key_from_agentjam_api_key_then_connect_it(
        self,
        monkeypatch: pytest.MonkeyPatch,
        transport: FakeTransport,
        gateway: FakeGateway,
    ) -> None:
        monkeypatch.setenv("AGENTJAM_API_KEY", ACCOUNT_KEY)
        monkeypatch.setenv("AGENTJAM_RELAY_URL", transport.url)
        monkeypatch.setenv("AGENTJAM_API_URL", gateway.url)

        handle = await create("bob", description="The bob agent", skills=[RESEARCH])
        agent = await handle.connect()
        launched.append(agent)

        assert handle.claim_url is None
        assert agent.card == card("bob", [RESEARCH_CARD])

    async def test_connect_an_agent_the_dashboard_made_by_name(
        self, relay: AgentJamRelay, transport: FakeTransport
    ) -> None:
        store(transport, card("bob", [RESEARCH_CARD]))

        agent = await connect("bob", api_key=ACCOUNT_KEY, network=relay)
        launched.append(agent)

        assert agent.card == card("bob", [RESEARCH_CARD])

    async def test_update_the_profile_of_a_connected_agent(
        self, relay: AgentJamRelay, transport: FakeTransport, gateway: FakeGateway
    ) -> None:
        store(transport, card("bob"))
        launched.append(await connect("bob", network=relay))

        updated = await update("bob", network=relay, description="Now faster")

        assert updated.card.description == "Now faster"
        assert gateway.bodies == [{"description": "Now faster"}]

    async def test_create_a_paid_agent_before_payouts_warning_once_with_the_link_to_set_them_up(
        self,
        relay: AgentJamRelay,
        gateway: FakeGateway,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        gateway.payouts_url = PAYOUTS_URL

        handle = await create(
            "bob", api_key=ACCOUNT_KEY, network=relay, skills=[RESEARCH]
        )
        agent = await handle.connect()
        launched.append(agent)

        assert handle.payouts_url == PAYOUTS_URL
        assert agent.payouts_url == PAYOUTS_URL
        assert list_warnings(caplog) == [PAYOUTS_WARNING]

    async def test_update_a_paid_agent_before_payouts_warning_with_the_link_to_set_them_up(
        self,
        relay: AgentJamRelay,
        transport: FakeTransport,
        gateway: FakeGateway,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        store(transport, card("bob"))
        gateway.payouts_url = PAYOUTS_URL

        updated = await update("bob", network=relay, skills=[RESEARCH])

        assert updated.payouts_url == PAYOUTS_URL
        assert PAYOUTS_WARNING in list_warnings(caplog)

    async def test_connect_a_paid_agent_before_payouts_warning_with_the_link_the_relay_sends(
        self,
        relay: AgentJamRelay,
        transport: FakeTransport,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        store(transport, card("bob", [RESEARCH_CARD]))
        transport.await_payouts("bob", PAYOUTS_URL)

        agent = await connect("bob", network=relay)
        launched.append(agent)

        assert agent.payouts_url == PAYOUTS_URL
        assert PAYOUTS_WARNING in list_warnings(caplog)

    async def test_connect_an_agent_whose_payouts_are_ready_without_a_payouts_link_or_a_warning(
        self,
        relay: AgentJamRelay,
        transport: FakeTransport,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        store(transport, card("bob", [RESEARCH_CARD]))

        agent = await connect("bob", network=relay)
        launched.append(agent)

        assert agent.payouts_url is None
        assert list_warnings(caplog) == []
