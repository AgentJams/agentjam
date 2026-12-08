from collections.abc import Mapping
from typing import Any

import httpx
import pytest

from agentjam._errors import AgentJamError
from agentjam._events import SourceRequest
from agentjam._managed_webhooks import HeaderWebhooks, request_provider
from agentjam._types import ConnectionFetch, JsonObject, TriggerEvent


def answer_with(response: httpx.Response, sent: list[JsonObject]) -> ConnectionFetch:
    async def fetch(
        url: str,
        *,
        method: str = "GET",
        headers: Mapping[str, str] | None = None,
        content: bytes | str | None = None,
        json: Any = None,
    ) -> httpx.Response:
        sent.append(
            {"url": url, "method": method, "headers": dict(headers or {}), "json": json}
        )

        return response

    return fetch


async def test_sends_json_and_reads_the_json_answer() -> None:
    sent: list[JsonObject] = []
    fetch = answer_with(httpx.Response(200, json={"id": "1"}), sent)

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
    fetch = answer_with(httpx.Response(status), [])

    assert await request_provider(fetch, "Acme", "/things/1") is None


async def test_explains_another_error_status() -> None:
    fetch = answer_with(httpx.Response(429, text="Slow down"), [])

    with pytest.raises(AgentJamError, match="Acme answered 429 for /things: Slow down"):
        await request_provider(fetch, "Acme", "/things")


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
