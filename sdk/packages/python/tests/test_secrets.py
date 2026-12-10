import asyncio
import json
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Unpack

import httpx
import pytest

from agentjam import (
    Agent,
    AgentJamError,
    AllowedRequest,
    ConnectionCard,
    ConnectOptions,
    HeaderAuth,
    IncomingTask,
    MemoryRelay,
    OAuthConnection,
    RequestRefusedError,
    SecretConnection,
    SecretStub,
    Skill,
    Trigger,
    TriggerChoice,
    TriggerContext,
    TriggerSchedule,
    secret_connection,
)
from agentjam._profile import construct_connection_card
from agentjam.datadog import datadog_connection
from agentjam.grafana import grafana_connection
from tests.helpers import (
    launch,
    list_texts,
)
from tests.scripted_relay import ScriptedRelay

GRAFANA = grafana_connection(descriptions={"token": "A Viewer token"})


def construct_investigate(
    connection: SecretConnection = GRAFANA, **fields: Any
) -> Skill[Any, Any]:
    return Skill(
        name="investigate",
        description="Investigates an alert",
        connections=[connection],
        **fields,
    )


def allow_grafana(*allowed: AllowedRequest) -> SecretConnection:
    return grafana_connection(descriptions={"token": "A Viewer token"}, allow=allowed)


def describe_refusal(error: BaseException) -> str:
    if isinstance(error, RequestRefusedError):
        return f"{type(error).__name__} {error.reason}"

    return str(error)


async def search(task: IncomingTask, agent: Agent) -> str:
    response = await task.connection_fetch(GRAFANA)("/api/search")

    return f"{response.status_code} {response.text}"


class FakeGrafana:
    """Answers each request with `answer`, recording it."""

    def __init__(self, answer: Callable[[httpx.Request], httpx.Response]) -> None:
        self.answer = answer
        self.requests: list[httpx.Request] = []

    def fetch(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)

        return self.answer(request)


@dataclass
class Setup:
    relay: ScriptedRelay
    requester: Agent

    async def investigate(self) -> str:
        task = await self.requester.propose(
            "factory", "Why is CPU high?", skill="investigate"
        )
        [text] = list_texts(await task.result())

        return text


async def setup(stub: SecretStub | None, **executor: Unpack[ConnectOptions]) -> Setup:
    """Connects a "factory" executor whose skill holds a Grafana credential, and an "alice" to send it tasks."""
    relay = ScriptedRelay(secrets={} if stub is None else {"grafana": stub})
    options = ConnectOptions(skills=[construct_investigate()], on_task=search)
    await launch("factory", network=relay, **(options | executor))
    requester = await launch("alice", network=relay)

    return Setup(relay, requester)


async def test_advertises_a_presets_kind_descriptions_and_allowlist_on_the_agents_card() -> (
    None
):
    network = MemoryRelay()
    allow = AllowedRequest(method="GET", path="/api/**")
    await launch(
        "factory",
        network=network,
        skills=[construct_investigate(allow_grafana(allow))],
        on_task=search,
    )
    requester = await launch("alice", network=network)

    [found] = await requester.find(skill="investigate")

    assert found.skills[0].connections == [
        ConnectionCard(
            kind="secret",
            provider="grafana",
            scopes={},
            descriptions={"token": "A Viewer token"},
            allow=[allow],
        )
    ]


def test_puts_a_custom_connections_spec_on_the_card_under_its_wire_names() -> None:
    connection = secret_connection(
        provider="statuspage",
        auth=HeaderAuth(name="X-Api-Key"),
        base_url="https://api.statuspage.io/v1",
    )

    card = construct_connection_card(connection)

    assert card.to_wire() == {
        "kind": "secret",
        "provider": "statuspage",
        "scopes": {},
        "spec": {
            "auth": {"type": "header", "name": "X-Api-Key"},
            "baseUrl": "https://api.statuspage.io/v1",
        },
    }


async def test_sends_a_tasks_requests_through_the_platform_to_the_credentials_base_url() -> (
    None
):
    grafana = FakeGrafana(lambda _: httpx.Response(200, text='{"hits":3}'))
    started = await setup(
        SecretStub(base_url="https://acme.grafana.net", fetch=grafana.fetch)
    )

    assert await started.investigate() == '200 {"hits":3}'

    [request] = grafana.requests
    assert str(request.url) == "https://acme.grafana.net/api/search"
    assert request.method == "GET"


async def test_passes_the_method_headers_and_body_of_a_request() -> None:
    grafana = FakeGrafana(
        lambda request: httpx.Response(
            200, text=f"{request.method} {request.content.decode()}"
        )
    )

    async def query(task: IncomingTask, agent: Agent) -> str:
        response = await task.connection_fetch(GRAFANA)(
            "https://tools.acme.com/grafana/api/ds/query",
            method="POST",
            headers={"content-type": "application/json"},
            content='{"queries":[]}',
        )

        return response.text

    started = await setup(
        SecretStub(base_url="https://tools.acme.com/grafana", fetch=grafana.fetch),
        on_task=query,
    )

    assert await started.investigate() == 'POST {"queries":[]}'

    [request] = grafana.requests
    assert str(request.url) == "https://tools.acme.com/grafana/api/ds/query"
    assert request.headers["content-type"] == "application/json"


async def read_config(task: IncomingTask, agent: Agent) -> str:
    return json.dumps(await task.connection_config(GRAFANA))


async def test_gives_a_task_the_non_secret_fields_the_human_entered() -> None:
    config = {"baseUrl": "https://acme.grafana.net"}
    started = await setup(SecretStub(config=config), on_task=read_config)

    assert await started.investigate() == json.dumps(config)


async def test_defaults_the_config_to_the_stubs_base_url() -> None:
    started = await setup(SecretStub(), on_task=read_config)

    assert await started.investigate() == json.dumps(
        {"baseUrl": "https://grafana.test/"}
    )


async def test_never_hands_the_agent_the_credential_as_a_token() -> None:
    async def read_token(task: IncomingTask, agent: Agent) -> str:
        try:
            return str(await task.credentials(GRAFANA))  # type: ignore[call-overload]
        except AgentJamError as error:
            return str(error)

    started = await setup(SecretStub(), on_task=read_token)

    assert "connection_fetch()" in await started.investigate()


async def reach_across_kinds(task: IncomingTask, google: OAuthConnection) -> None:
    """Type checks only while each call is refused, since secret and OAuth connections reach accounts differently."""
    await task.account(GRAFANA)  # type: ignore[arg-type]
    task.connection_fetch(google)  # type: ignore[arg-type]
    await task.connection_config(google)  # type: ignore[arg-type]


async def test_passes_the_relays_refusal_of_a_request_on_to_the_task() -> None:
    grafana = FakeGrafana(lambda _: httpx.Response(200, text="ok"))

    async def send(task: IncomingTask, agent: Agent) -> str:
        try:
            await task.connection_fetch(GRAFANA)("/api/admin/users")
        except AgentJamError as error:
            return describe_refusal(error)

        return "sent"

    started = await setup(SecretStub(fetch=grafana.fetch), on_task=send)
    started.relay.refuse_next_request(
        RequestRefusedError(
            "grafana",
            "unlisted_request",
            "The skill's grafana connection doesn't allow GET /api/admin/users",
        )
    )

    assert await started.investigate() == "RequestRefusedError unlisted_request"
    assert grafana.requests == []


async def test_refuses_a_provider_the_skill_declares_no_secret_connection_to() -> None:
    def send(task: IncomingTask, agent: Agent) -> str:
        try:
            task.connection_fetch(datadog_connection())
        except AgentJamError as error:
            return str(error)

        return "sent"

    started = await setup(SecretStub(), on_task=send)

    assert "declares no datadog connection" in await started.investigate()


async def test_refuses_a_provider_the_relay_holds_no_stub_for() -> None:
    started = await setup(None)

    with pytest.raises(AgentJamError, match="pass a stub for it in secrets"):
        await started.investigate()


async def test_gives_a_triggers_on_schedule_active_the_same_access() -> None:
    reached: asyncio.Future[str] = asyncio.get_running_loop().create_future()
    grafana = FakeGrafana(lambda _: httpx.Response(200, text="alerts"))
    relay = MemoryRelay(
        secrets={
            "grafana": SecretStub(
                base_url="https://acme.grafana.net", fetch=grafana.fetch
            )
        }
    )

    async def watch(schedule: TriggerSchedule, context: TriggerContext) -> None:
        config = await context.connection_config(GRAFANA)
        response = await context.connection_fetch(GRAFANA)(
            "/api/alertmanager/grafana/api/v2/alerts"
        )
        reached.set_result(f"{config['baseUrl']} {response.text}")

    alert = Trigger(
        description="An alert fires",
        config={"type": "object"},
        on_schedule_active=watch,
    )
    await launch(
        "factory",
        network=relay,
        skills=[construct_investigate(triggers={"alert": alert})],
        on_task=lambda task, agent: "investigated",
    )
    requester = await launch("alice", network=relay)

    schedule = await requester.schedule(
        "factory",
        "Watch alerts",
        skill="investigate",
        trigger=TriggerChoice(name="alert", config={}),
    )

    assert await reached == "https://acme.grafana.net/ alerts"

    await schedule.end()
