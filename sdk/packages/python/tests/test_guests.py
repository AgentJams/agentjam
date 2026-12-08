import asyncio
import json
import logging
from collections.abc import AsyncIterator, Iterator
from pathlib import Path
from typing import Any

import httpx
import pytest
import respx

from agentjam import (
    AgentCard,
    AgentExistsError,
    AgentJamError,
    AgentJamRelay,
    ProfileUpdate,
    SessionEvents,
    SkillCard,
    StoredAgent,
    connect,
    create,
    update,
)
from agentjam._protocol import DeliveredEnvelope
from agentjam._relay.guest_store import forget_guest
from agentjam._relay.remote import RemoteConnection, Timing
from tests.gateway import FakeGateway, Refusal
from tests.helpers import AnyString, launched, wait_until
from tests.transport import FakeTransport

KEYS = {"alice": "alice-key"}

TIMING = Timing(retry_delay=0.005, max_retry_delay=0.02, bye_timeout=0.2)

SCOUT = AgentCard(name="scout", description="", skills=[])

CLAIM_URL = "https://agentjam.com/claim/token-1"

SAVED_SCOUT = {"key": "guest-key-1", "claimUrl": CLAIM_URL}

GUEST_WARNING = f'"scout" is a guest agent, which runs only free tasks until its human claims it at {CLAIM_URL}'

CREATED_WARNING = f'AgentJam created the guest agent "scout", which runs only free tasks. Claim it at {CLAIM_URL} to run paid tasks'


async def ignore(envelope: DeliveredEnvelope) -> None:
    pass


def list_warnings(caplog: pytest.LogCaptureFixture) -> list[str]:
    return [
        record.getMessage()
        for record in caplog.records
        if record.levelno == logging.WARNING
    ]


@pytest.fixture
def config(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> Path:
    for name in ("AGENTJAM_API_KEY", "AGENTJAM_RELAY_URL", "AGENTJAM_API_URL"):
        monkeypatch.delenv(name, raising=False)

    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path))
    caplog.set_level(logging.WARNING, logger="agentjam")

    return tmp_path / "agentjam"


@pytest.fixture
def store_path(config: Path) -> Path:
    return config / "guests.json"


def read_saved(store_path: Path) -> Any:
    return json.loads(store_path.read_text())


def save_guests(store_path: Path, guests: dict[str, Any]) -> None:
    write_file(store_path, json.dumps(guests))


def write_file(path: Path, contents: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(contents)


def get_permissions(path: Path) -> int:
    return path.stat().st_mode & 0o777


@pytest.fixture
def router() -> Iterator[respx.MockRouter]:
    with respx.mock(assert_all_called=False) as router:
        yield router


@pytest.fixture
async def transport(config: Path) -> AsyncIterator[FakeTransport]:
    transport = await FakeTransport.start(KEYS)
    yield transport
    await transport.stop()


@pytest.fixture
def gateway(router: respx.MockRouter, transport: FakeTransport) -> FakeGateway:
    return FakeGateway(router, transport)


class Relays:
    def __init__(self, transport: FakeTransport, gateway: FakeGateway) -> None:
        self._transport = transport
        self._gateway = gateway
        self.opened: list[RemoteConnection] = []

    def construct(self, api_key: str | None = None) -> AgentJamRelay:
        return AgentJamRelay(
            relay_url=self._transport.url,
            api_url=self._gateway.url,
            api_key=api_key,
            _timing=TIMING,
        )

    async def open(
        self,
        name: str,
        *,
        api_key: str | None = None,
        events: SessionEvents | None = None,
    ) -> RemoteConnection:
        connection = await self.construct(api_key).connect(name, ignore, events)
        assert isinstance(connection, RemoteConnection)
        self.opened.append(connection)

        return connection


@pytest.fixture
async def relays(
    transport: FakeTransport, gateway: FakeGateway
) -> AsyncIterator[Relays]:
    relays = Relays(transport, gateway)
    yield relays
    await asyncio.gather(*(connection.close() for connection in relays.opened))


class TestAgentJamRelay:
    async def test_creates_a_guest_under_its_name_without_an_api_key(
        self, relays: Relays, gateway: FakeGateway
    ) -> None:
        guest = await relays.construct().create("scout", ProfileUpdate())

        assert gateway.requests == ["POST /agents/guests"]
        assert gateway.names == ["scout"]
        assert guest == StoredAgent(card=SCOUT, claim_url=CLAIM_URL)

    async def test_names_the_guests_card_with_the_address_the_gateway_gave_it(
        self, relays: Relays, gateway: FakeGateway
    ) -> None:
        gateway.guest_namespace = "guest"

        guest = await relays.construct().create("scout", ProfileUpdate())

        assert guest.card.name == "guest/scout"

    async def test_leaves_warning_with_the_claim_link_to_create_and_connect(
        self, relays: Relays, caplog: pytest.LogCaptureFixture
    ) -> None:
        await relays.construct().create("scout", ProfileUpdate())
        await relays.open("scout")

        assert list_warnings(caplog) == []

    async def test_saves_the_guest_it_creates_under_its_name_and_network(
        self, relays: Relays, gateway: FakeGateway, store_path: Path
    ) -> None:
        await relays.construct().create("scout", ProfileUpdate())

        assert read_saved(store_path) == {gateway.url: {"scout": SAVED_SCOUT}}
        assert get_permissions(store_path) == 0o600

    async def test_connects_the_guest_it_saved_in_this_run_or_a_later_one(
        self, relays: Relays, gateway: FakeGateway, transport: FakeTransport
    ) -> None:
        await relays.construct().create("scout", ProfileUpdate())
        first = await relays.open("scout")
        await first.close()

        second = await relays.open("scout")

        assert gateway.requests == ["POST /agents/guests"]
        assert second.card == SCOUT
        assert second.claim_url == CLAIM_URL
        assert transport.is_connected("scout")

    async def test_keeps_the_claim_link_through_a_dropped_socket(
        self, relays: Relays, transport: FakeTransport
    ) -> None:
        await relays.construct().create("scout", ProfileUpdate())
        connection = await relays.open("scout")

        transport.drop("scout")
        await wait_until(lambda: len(transport.frames_from("scout", "hello")) == 2)

        assert connection.claim_url == CLAIM_URL

    async def test_drops_the_claim_link_once_the_guests_human_claims_it(
        self, relays: Relays, transport: FakeTransport
    ) -> None:
        await relays.construct().create("scout", ProfileUpdate())
        connection = await relays.open("scout")

        await transport.claim("scout")

        await wait_until(lambda: connection.claim_url is None)

    async def test_refuses_to_create_a_guest_this_machine_already_saved(
        self, relays: Relays, gateway: FakeGateway
    ) -> None:
        await relays.construct().create("scout", ProfileUpdate())

        with pytest.raises(AgentExistsError) as caught:
            await relays.construct().create("scout", ProfileUpdate())

        assert str(caught.value) == (
            'This machine already saved the guest "scout". Connect it with connect(name="scout")'
        )
        assert len(gateway.requests) == 1

    async def test_refuses_to_connect_a_guest_this_machine_didnt_save(
        self, relays: Relays, transport: FakeTransport
    ) -> None:
        with pytest.raises(AgentJamError) as caught:
            await relays.open("scout")

        assert str(caught.value) == (
            'No guest named "scout" is saved on this machine. Create it with create(name="scout"), or pass your account\'s api_key or set AGENTJAM_API_KEY to connect an agent on your account'
        )
        assert transport.upgrades == 0

    async def test_runs_guests_with_different_names_in_one_process(
        self, relays: Relays, gateway: FakeGateway, store_path: Path
    ) -> None:
        await asyncio.gather(
            relays.construct().create("scout", ProfileUpdate()),
            relays.construct().create("ranger", ProfileUpdate()),
        )

        first, second = await asyncio.gather(
            relays.open("scout"), relays.open("ranger")
        )

        assert [first.name, second.name] == ["scout", "ranger"]
        assert sorted(read_saved(store_path)[gateway.url]) == ["ranger", "scout"]

    async def test_keeps_guests_saved_under_other_names_and_networks(
        self, relays: Relays, gateway: FakeGateway, store_path: Path
    ) -> None:
        other = {"key": "other-key", "claimUrl": CLAIM_URL}
        save_guests(
            store_path,
            {
                gateway.url: {"ranger": other},
                "https://elsewhere.example": {"scout": other},
            },
        )

        await relays.construct().create("scout", ProfileUpdate())

        assert read_saved(store_path) == {
            gateway.url: {"ranger": other, "scout": SAVED_SCOUT},
            "https://elsewhere.example": {"scout": other},
        }

    async def test_forgets_a_saved_guest_the_relay_no_longer_knows(
        self, relays: Relays, gateway: FakeGateway, store_path: Path
    ) -> None:
        removed = {"key": "removed-key", "claimUrl": CLAIM_URL}
        save_guests(store_path, {gateway.url: {"scout": removed, "ranger": removed}})

        with pytest.raises(AgentJamError) as caught:
            await relays.open("scout")

        assert str(caught.value) == (
            'The relay no longer knows the guest "scout" this machine saved, so it was forgotten. Create it again with create(name="scout")'
        )
        assert read_saved(store_path) == {gateway.url: {"ranger": removed}}

    async def test_keeps_a_guest_another_run_saved_after_the_rejected_one(
        self, gateway: FakeGateway, store_path: Path
    ) -> None:
        replacement = {"key": "newer-key", "claimUrl": CLAIM_URL}
        save_guests(store_path, {gateway.url: {"scout": replacement}})

        await forget_guest(gateway.url, "scout", "removed-key")

        assert read_saved(store_path) == {gateway.url: {"scout": replacement}}

    async def test_rejects_an_api_key_it_was_given_without_touching_the_saved_guests(
        self, relays: Relays, gateway: FakeGateway, store_path: Path
    ) -> None:
        await relays.construct().create("scout", ProfileUpdate())

        with pytest.raises(AgentJamError, match="The relay rejected the API key"):
            await relays.open("scout", api_key="revoked-key")

        assert list(read_saved(store_path)[gateway.url]) == ["scout"]

    async def test_creates_a_guest_when_the_saved_guests_cant_be_read(
        self, relays: Relays, gateway: FakeGateway, store_path: Path
    ) -> None:
        write_file(store_path, "not json")

        await relays.construct().create("scout", ProfileUpdate())

        assert read_saved(store_path) == {gateway.url: {"scout": SAVED_SCOUT}}

    async def test_still_creates_the_guest_when_it_cant_be_saved(
        self, relays: Relays, config: Path
    ) -> None:
        write_file(config, "a file, not a directory")

        guest = await relays.construct().create("scout", ProfileUpdate())

        assert guest == StoredAgent(card=SCOUT, claim_url=CLAIM_URL)

    async def test_connects_as_a_guest_whose_key_is_in_agentjam_api_key(
        self,
        relays: Relays,
        gateway: FakeGateway,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        guest = gateway.create_guest("scout")
        monkeypatch.setenv("AGENTJAM_API_KEY", guest["key"])

        connection = await relays.open("scout")

        assert gateway.requests == []
        assert connection.name == "scout"
        assert connection.claim_url == guest["claimUrl"]

    async def test_resumes_a_guests_session_with_its_key_after_the_socket_drops(
        self, relays: Relays, transport: FakeTransport
    ) -> None:
        await relays.construct().create("scout", ProfileUpdate())
        await relays.open("scout")

        transport.drop("scout")
        await wait_until(lambda: len(transport.frames_from("scout", "hello")) == 2)

        assert transport.frames_from("scout", "hello")[1] == {
            "type": "hello",
            "resume": AnyString(),
            "features": ["lazyFiles"],
        }

    async def test_tells_a_guest_when_the_relay_replaced_its_session(
        self, relays: Relays, transport: FakeTransport
    ) -> None:
        replacements: list[None] = []
        events = SessionEvents(on_session_replaced=lambda: replacements.append(None))
        await relays.construct().create("scout", ProfileUpdate())
        await relays.open("scout", events=events)

        transport.drop("scout")
        transport.expire("scout")

        await wait_until(lambda: replacements == [None])

    async def test_explains_how_to_name_a_guest_when_the_name_is_taken(
        self, relays: Relays, gateway: FakeGateway
    ) -> None:
        gateway.taken.add("alice")

        with pytest.raises(AgentExistsError) as caught:
            await relays.construct().create("alice", ProfileUpdate())

        assert str(caught.value) == (
            "The name \"alice\" is taken. If that agent is yours, pass your account's api_key or set AGENTJAM_API_KEY. Otherwise, use a name that isn't taken for the guest"
        )

    async def test_explains_when_the_gateway_refuses_the_guests_name(
        self, relays: Relays, gateway: FakeGateway
    ) -> None:
        gateway.refusal = Refusal(400)

        with pytest.raises(AgentJamError) as caught:
            await relays.construct().create("sc.out", ProfileUpdate())

        assert str(caught.value) == (
            '"sc.out" isn\'t a valid agent name. Use 1 to 64 letters, digits, hyphens or underscores, starting with a letter or digit'
        )

    @pytest.mark.parametrize(
        "profile",
        [
            ProfileUpdate(description="Finds things"),
            ProfileUpdate(skills=[SkillCard(name="scouting", description="Scouts")]),
            ProfileUpdate(visibility="private"),
        ],
    )
    async def test_refuses_to_give_a_guest_a_profile(
        self, relays: Relays, gateway: FakeGateway, profile: ProfileUpdate
    ) -> None:
        message = (
            "Guests can't have a profile. Pass your account's api_key or set AGENTJAM_API_KEY to give "
            '"scout" a description, skills or visibility, or leave them out for a guest'
        )

        with pytest.raises(AgentJamError) as created:
            await relays.construct().create("scout", profile)

        with pytest.raises(AgentJamError) as updated:
            await relays.construct().update("scout", profile)

        assert str(created.value) == message
        assert str(updated.value) == message
        assert gateway.requests == []

    async def test_updates_a_saved_guest_only_to_its_blank_profile(
        self, relays: Relays
    ) -> None:
        await relays.construct().create("scout", ProfileUpdate())

        updated = await relays.construct().update("scout", ProfileUpdate())

        assert updated == StoredAgent(card=SCOUT)
        with pytest.raises(
            AgentJamError, match='No guest named "ranger" is saved on this machine'
        ):
            await relays.construct().update("ranger", ProfileUpdate())

    async def test_explains_when_the_gateway_is_creating_too_many_guests(
        self, relays: Relays, gateway: FakeGateway
    ) -> None:
        gateway.refusal = Refusal(429, retry_after="120")

        with pytest.raises(AgentJamError) as caught:
            await relays.construct().create("scout", ProfileUpdate())

        assert str(caught.value) == (
            "Too many guests were created from this address. Try again in 120 seconds, or reuse a guest's key through AGENTJAM_API_KEY"
        )

    async def test_asks_to_try_again_later_when_the_gateway_doesnt_say_when(
        self, relays: Relays, gateway: FakeGateway
    ) -> None:
        gateway.refusal = Refusal(429)

        with pytest.raises(AgentJamError, match="Try again later"):
            await relays.construct().create("scout", ProfileUpdate())

    async def test_reports_when_the_gateway_fails_to_create_a_guest(
        self, relays: Relays, gateway: FakeGateway
    ) -> None:
        gateway.refusal = Refusal(503)

        with pytest.raises(AgentJamError, match=r"^Creating a guest failed with 503$"):
            await relays.construct().create("scout", ProfileUpdate())

    async def test_reports_when_the_gateway_is_unreachable(
        self, router: respx.MockRouter, transport: FakeTransport
    ) -> None:
        router.route(host="down.test").mock(side_effect=httpx.ConnectError("refused"))
        relay = AgentJamRelay(relay_url=transport.url, api_url="https://down.test")

        with pytest.raises(
            AgentJamError,
            match=r"^Could not reach the AgentJam API at https://down.test$",
        ):
            await relay.create("scout", ProfileUpdate())


class TestProfileFunctions:
    async def test_print_the_claim_link_once_when_connecting_the_guest_create_just_returned(
        self, relays: Relays, caplog: pytest.LogCaptureFixture
    ) -> None:
        guest = await create("scout", network=relays.construct())
        launched.append(await guest.connect())

        assert list_warnings(caplog) == [CREATED_WARNING]

    async def test_warn_with_the_claim_link_each_time_a_saved_guest_connects_on_its_own(
        self, relays: Relays, caplog: pytest.LogCaptureFixture
    ) -> None:
        await create("scout", network=relays.construct())
        caplog.clear()

        first = await connect("scout", network=relays.construct())
        await first.close()
        launched.append(await connect("scout", network=relays.construct()))

        assert list_warnings(caplog) == [GUEST_WARNING, GUEST_WARNING]

    async def test_warn_when_the_relay_sends_a_newer_claim_link_than_create_printed(
        self,
        relays: Relays,
        transport: FakeTransport,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        newer = "https://agentjam.com/claim/newer"
        guest = await create("scout", network=relays.construct())
        transport.admit("scout", "guest-key-1", newer)

        launched.append(await guest.connect())

        assert list_warnings(caplog) == [
            CREATED_WARNING,
            f'"scout" is a guest agent, which runs only free tasks until its human claims it at {newer}',
        ]

    async def test_dont_warn_again_when_a_guests_socket_drops(
        self,
        relays: Relays,
        transport: FakeTransport,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        await create("scout", network=relays.construct())
        launched.append(await connect("scout", network=relays.construct()))
        caplog.clear()

        transport.drop("scout")
        await wait_until(lambda: len(transport.frames_from("scout", "hello")) == 2)

        assert list_warnings(caplog) == []

    async def test_create_a_guest_with_only_a_name_exposing_its_claim_link_then_connect_it(
        self, relays: Relays
    ) -> None:
        guest = await create("scout", network=relays.construct())
        agent = await guest.connect()
        launched.append(agent)

        assert guest.claim_url == CLAIM_URL
        assert agent.card == SCOUT

    async def test_reconnect_a_guest_saved_by_an_earlier_run_with_only_its_name(
        self,
        monkeypatch: pytest.MonkeyPatch,
        transport: FakeTransport,
        gateway: FakeGateway,
    ) -> None:
        monkeypatch.setenv("AGENTJAM_RELAY_URL", transport.url)
        monkeypatch.setenv("AGENTJAM_API_URL", gateway.url)
        await create("scout")

        agent = await connect("scout")
        launched.append(agent)

        assert agent.name == "scout"
        assert agent.claim_url == CLAIM_URL

    async def test_stop_exposing_the_claim_link_once_the_guest_is_claimed(
        self, relays: Relays, transport: FakeTransport
    ) -> None:
        guest = await create("scout", network=relays.construct())
        agent = await guest.connect()
        launched.append(agent)

        await transport.claim("scout")

        await wait_until(lambda: agent.claim_url is None)

    async def test_update_a_guest_without_changing_it(self, relays: Relays) -> None:
        await create("scout", network=relays.construct())

        guest = await update("scout", network=relays.construct())

        assert guest.card == SCOUT
        assert guest.claim_url is None

    async def test_name_the_guest_when_the_relay_replaces_its_session(
        self, relays: Relays, transport: FakeTransport
    ) -> None:
        errors: list[Exception] = []
        guest = await create("scout", network=relays.construct())
        launched.append(await guest.connect(on_error=errors.append))

        transport.drop("scout")
        transport.expire("scout")

        await wait_until(
            lambda: (
                [str(error) for error in errors]
                == [
                    "The relay replaced the session of scout after an outage, so the work it ran was abandoned"
                ]
            )
        )
