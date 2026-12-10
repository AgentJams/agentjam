import asyncio
from collections.abc import Callable, Mapping
from datetime import UTC, datetime, timedelta
from email.utils import format_datetime
from typing import Any

import httpx
import pytest

from agentjam._errors import AgentJamError
from agentjam._events import SourceRequest
from agentjam._managed_webhooks import HeaderWebhooks, request_provider
from agentjam._types import ConnectionFetch, JsonObject, TriggerEvent
from tests.helpers import FakeClock

BUDGET_SECONDS = 90


def answer_in_turn(
    *responses: httpx.Response, sent: list[JsonObject] | None = None
) -> ConnectionFetch:
    """Answers each request with the next of `responses`, repeating the last once they run out."""
    remaining = list(responses)

    async def fetch(
        url: str,
        *,
        method: str = "GET",
        headers: Mapping[str, str] | None = None,
        content: bytes | str | None = None,
        json: Any = None,
    ) -> httpx.Response:
        if sent is not None:
            sent.append(
                {
                    "url": url,
                    "method": method,
                    "headers": dict(headers or {}),
                    "json": json,
                }
            )

        return remaining.pop(0) if len(remaining) > 1 else remaining[0]

    return fetch


async def wait_out(clock: FakeClock, seconds: int) -> None:
    """Moves the clock forward a second at a time, so each retry's wait starts once the one before ends."""
    for _ in range(seconds):
        await clock.advance(1)


async def test_sends_json_and_reads_the_json_answer() -> None:
    sent: list[JsonObject] = []
    fetch = answer_in_turn(httpx.Response(200, json={"id": "1"}), sent=sent)

    body = await request_provider(
        fetch, "Acme", "/things", method="POST", body={"name": "thing"}
    )

    assert body == {"id": "1"}
    assert sent == [
        {
            "url": "/things",
            "method": "POST",
            "headers": {
                "accept": "application/json",
                "content-type": "application/json",
            },
            "json": {"name": "thing"},
        }
    ]


@pytest.mark.parametrize("status", [404, 204], ids=["missing", "empty"])
async def test_reads_nothing_when_what_it_names_is_missing_or_the_answer_is_empty(
    status: int,
) -> None:
    fetch = answer_in_turn(httpx.Response(status))

    assert await request_provider(fetch, "Acme", "/things/1") is None


async def test_explains_another_error_status() -> None:
    fetch = answer_in_turn(httpx.Response(403, text="Forbidden"))

    with pytest.raises(AgentJamError, match="Acme answered 403 for /things: Forbidden"):
        await request_provider(fetch, "Acme", "/things")


@pytest.mark.parametrize(
    ("method", "status"),
    [
        ("GET", 503),
        ("GET", 502),
        ("PUT", 504),
        ("DELETE", 429),
        ("POST", 503),
        ("POST", 429),
    ],
)
async def test_retries_a_request_the_provider_failed_to_answer(
    clock: FakeClock, method: str, status: int
) -> None:
    sent: list[JsonObject] = []
    fetch = answer_in_turn(
        httpx.Response(status, text="Loading"),
        httpx.Response(200, json={"id": "1"}),
        sent=sent,
    )

    request = asyncio.create_task(
        request_provider(fetch, "Acme", "/things", method=method)
    )
    await clock.advance(1)

    assert await request == {"id": "1"}
    assert len(sent) == 2


@pytest.mark.parametrize(
    ("method", "status"), [("GET", 500), ("POST", 502), ("POST", 504)]
)
async def test_does_not_retry_a_request_the_provider_may_have_handled(
    method: str, status: int
) -> None:
    sent: list[JsonObject] = []
    fetch = answer_in_turn(
        httpx.Response(status, text="Broken"),
        httpx.Response(200, json={"id": "1"}),
        sent=sent,
    )

    with pytest.raises(
        AgentJamError, match=f"Acme answered {status} for /things: Broken"
    ):
        await request_provider(fetch, "Acme", "/things", method=method)
    assert len(sent) == 1


def format_date_in(seconds: int) -> str:
    return format_datetime(datetime.now(UTC) + timedelta(seconds=seconds), usegmt=True)


@pytest.mark.parametrize(
    "format_retry_after",
    [str, format_date_in],
    ids=["seconds", "http-date"],
)
async def test_waits_as_long_as_a_retry_after_asks(
    clock: FakeClock, format_retry_after: Callable[[int], str]
) -> None:
    sent: list[JsonObject] = []
    headers = {"retry-after": format_retry_after(30)}
    fetch = answer_in_turn(
        httpx.Response(429, text="Slow down", headers=headers),
        httpx.Response(200, json={}),
        sent=sent,
    )

    request = asyncio.create_task(request_provider(fetch, "Acme", "/things"))
    await clock.advance(28)

    assert len(sent) == 1

    await clock.advance(2)

    assert await request == {}
    assert len(sent) == 2


async def test_gives_up_with_the_providers_answer_once_refusals_outlast_its_budget(
    clock: FakeClock,
) -> None:
    sent: list[JsonObject] = []
    fetch = answer_in_turn(httpx.Response(503, text="Loading"), sent=sent)

    request = asyncio.create_task(request_provider(fetch, "Acme", "/things"))
    await wait_out(clock, BUDGET_SECONDS)

    with pytest.raises(AgentJamError, match="Acme answered 503 for /things: Loading"):
        await request
    assert len(sent) > 2


async def test_waits_no_longer_than_its_budget_for_a_retry_after(
    clock: FakeClock,
) -> None:
    sent: list[JsonObject] = []
    fetch = answer_in_turn(
        httpx.Response(503, text="Loading", headers={"retry-after": "3600"}),
        sent=sent,
    )

    request = asyncio.create_task(request_provider(fetch, "Acme", "/things"))
    await clock.advance(BUDGET_SECONDS)

    with pytest.raises(AgentJamError, match="Acme answered 503 for /things: Loading"):
        await request
    assert len(sent) == 2


async def test_rejects_a_request_naming_no_schedule_webhook() -> None:
    read: list[JsonObject] = []

    def record(payload: JsonObject) -> list[TriggerEvent]:
        read.append(payload)

        return []

    delivery = await HeaderWebhooks("acme", "secret", record).receive(
        SourceRequest(headers={"x-agentjam-secret": "anything"}, body="{}")
    )

    assert delivery.response.status == 401
    assert read == []
