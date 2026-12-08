import asyncio
from unittest.mock import AsyncMock

import httpx
import pytest

from agentjam import (
    AccountRevocation,
    Agent,
    AgentJamError,
    DeclaredConnection,
    IncomingTask,
    MemoryRelay,
    ReportedEvent,
    RevokedAccount,
    Skill,
    SourceDelivery,
    SourceEvent,
    SourceRequest,
    SourceResponse,
    Trigger,
    TriggerActivation,
    TriggerChoice,
    TriggerEvent,
    read_source_request,
)
from tests.helpers import flush, launch, take_first
from tests.sources import RevokingSource

ANSWER = SourceResponse(status=200, body="ok")

NEW_EMAIL = ReportedEvent(
    event_keys=["mail:inbox@acme.com"],
    event=TriggerEvent(id="m1", summary="New email", data={"messageId": "m1"}),
)

UNINSTALLED = RevokedAccount(
    provider="mail",
    revocation=AccountRevocation(
        id="acme", subject="U1", reason="The workspace uninstalled the app"
    ),
)

MAILBOX = Trigger(
    description="Fires for each new email",
    config={"type": "object", "properties": {}},
    on_schedule_active=lambda schedule, context: TriggerActivation(
        event_keys=["mail:inbox@acme.com"]
    ),
)

EMPTY_REQUEST = SourceRequest(headers={}, body="{}")


class FakeSource:
    """An event source that answers every request with `ANSWER` and `events`, recording what it received."""

    def __init__(self, events: list[SourceEvent]) -> None:
        self.events = events
        self.received: list[SourceRequest | httpx.Request] = []

    async def receive(self, request: SourceRequest | httpx.Request) -> SourceDelivery:
        self.received.append(request)

        return SourceDelivery(response=ANSWER, events=self.events)


def construct_mail() -> RevokingSource:
    """Returns a mail connection whose human is always connected, recording the accounts it revokes."""
    return RevokingSource("mail", ["read"])


async def setup(
    connections: list[DeclaredConnection] | None = None,
) -> tuple[Agent, Agent, list[BaseException]]:
    """Connects an "inbox" executor whose skill has the mailbox trigger and `connections`, and an "alice" to schedule it."""
    errors: list[BaseException] = []
    relay = MemoryRelay()
    triage = Skill(
        name="triage",
        description="Triages email",
        triggers={"new-email": MAILBOX},
        connections=connections or [],
    )

    def perform(task: IncomingTask, agent: Agent) -> str:
        return f"Triaged {task.event.id if task.event else None}"

    executor = await launch(
        "inbox",
        network=relay,
        skills=[triage],
        on_task=perform,
        on_error=errors.append,
    )
    requester = await launch("alice", network=relay)

    return executor, requester, errors


async def test_dispatches_each_event_the_source_reads_and_answers_with_its_response() -> (
    None
):
    executor, requester, _ = await setup()
    source = FakeSource([NEW_EMAIL])
    request = httpx.Request("POST", "https://inbox.example.com/events", content=b"{}")

    schedule = await requester.schedule(
        "inbox",
        "Triage my email",
        skill="triage",
        trigger=TriggerChoice(name="new-email", config={}),
    )
    first_run = asyncio.create_task(take_first(schedule.runs()))
    await flush()
    response = await executor.receive_events(source, request)
    async with asyncio.timeout(1):
        run = await first_run

    assert response is ANSWER
    assert source.received == [request]
    assert run is not None
    assert run.event == TriggerEvent(id="m1", summary="New email")

    await schedule.end()


async def test_ends_the_grants_of_an_account_the_provider_revoked_through_its_connections() -> (
    None
):
    mail = construct_mail()
    executor, _, errors = await setup([mail])

    await executor.receive_events(FakeSource([UNINSTALLED]), EMPTY_REQUEST)

    assert mail.revoked == [
        AccountRevocation(
            id="acme", subject="U1", reason="The workspace uninstalled the app"
        )
    ]
    assert errors == []


async def test_answers_the_provider_even_when_an_event_fails_reporting_the_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    failure = RuntimeError("The relay is down")
    mail = construct_mail()
    executor, _, errors = await setup([mail])
    monkeypatch.setattr(executor, "dispatch", AsyncMock(side_effect=failure))

    response = await executor.receive_events(
        FakeSource([NEW_EMAIL, UNINSTALLED]), EMPTY_REQUEST
    )

    assert response is ANSWER
    assert errors == [failure]
    assert len(mail.revoked) == 1


async def test_reports_a_revoked_account_no_connection_can_end() -> None:
    executor, _, errors = await setup()

    await executor.receive_events(FakeSource([UNINSTALLED]), EMPTY_REQUEST)

    assert len(errors) == 1
    assert isinstance(errors[0], AgentJamError)
    assert "no mail connection can revoke accounts" in str(errors[0])


async def test_reads_an_httpx_requests_headers_and_raw_body() -> None:
    request = httpx.Request(
        "POST",
        "https://inbox.example.com/events",
        headers={"X-Signature": "v0=abc"},
        content=b'{"type":"event"}',
    )

    received = await read_source_request(request)

    assert received.headers.get("x-signature") == "v0=abc"
    assert received.body == '{"type":"event"}'


async def test_reads_a_frameworks_headers_and_raw_body_as_text_or_bytes() -> None:
    from_bytes = await read_source_request(
        SourceRequest(headers={"X-Signature": "v0=abc"}, body=b'{"type":"event"}')
    )
    from_text = await read_source_request(SourceRequest(headers={}, body="raw"))

    assert from_bytes.headers.get("x-signature") == "v0=abc"
    assert from_bytes.body == '{"type":"event"}'
    assert from_text.body == "raw"


async def test_reads_a_frameworks_multi_valued_headers_joined_and_its_headers_object_as_is() -> (
    None
):
    headers = httpx.Headers(
        [
            ("x-signature", "v0=abc"),
            ("x-forwarded-for", "10.0.0.1"),
            ("x-forwarded-for", "10.0.0.2"),
        ]
    )

    received = await read_source_request(
        SourceRequest(headers=headers, body=b'{"type":"event"}')
    )

    assert received.headers.get("x-signature") == "v0=abc"
    assert received.headers.get("x-forwarded-for") == "10.0.0.1, 10.0.0.2"
    assert "x-missing" not in received.headers
    assert received.body == '{"type":"event"}'
