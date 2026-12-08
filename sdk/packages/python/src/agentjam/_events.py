import json
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Literal, Protocol, TypeAlias

import httpx

from agentjam._providers import AccountRevocation
from agentjam._types import JsonObject, TriggerEvent

MAX_EVENT_KEYS = 20
"""The most keys a schedule subscribes to, or an event is dispatched under."""

MAX_EVENT_KEY_LENGTH = 256
"""The most characters an event key may have."""

MAX_EVENT_DATA_BYTES = 64 * 1024
"""The most bytes of JSON an event's `data` may take."""


def compute_json_bytes(value: object) -> int:
    """Measures `value` as the bytes of its JSON, as JavaScript would serialize it."""
    serialized = json.dumps(value, separators=(",", ":"), ensure_ascii=False)

    return len(serialized.encode(errors="surrogatepass"))


def fit_largest_fields(
    fields: JsonObject, construct: Callable[[JsonObject, list[str]], JsonObject]
) -> JsonObject:
    """Builds an event's data from `fields` with `construct`, leaving the largest fields out until its JSON fits.

    `construct` gets the fields kept and the names of those left out.
    """
    largest_first = sorted(
        fields, key=lambda key: compute_json_bytes(fields[key]), reverse=True
    )
    omitted: list[str] = []
    fitted = construct(fields, [])
    for key in largest_first:
        if compute_json_bytes(fitted) <= MAX_EVENT_DATA_BYTES:
            break

        omitted.append(key)
        kept = {name: value for name, value in fields.items() if name not in omitted}
        fitted = construct(kept, list(omitted))

    return fitted


@dataclass(frozen=True, kw_only=True)
class SourceRequest:
    """A provider's webhook request, as the headers and raw body any server framework hands over."""

    headers: Mapping[str, str]
    """The request's headers, whose names are read case-insensitively."""
    body: str | bytes
    """The body exactly as the provider sent it, since providers sign the raw bytes."""


@dataclass(frozen=True, kw_only=True)
class ReceivedRequest:
    """A webhook request's headers and raw body, read the same way whichever shape it came in."""

    headers: httpx.Headers
    """The request's headers, read case-insensitively."""
    body: str
    """The request's body, decoded as UTF-8."""


@dataclass(frozen=True, kw_only=True)
class SourceResponse:
    """The answer an event source's endpoint sends back to the provider."""

    status: int
    headers: Mapping[str, str] | None = None
    body: str | None = None


@dataclass(frozen=True, kw_only=True)
class ReportedEvent:
    """An event a provider's webhook reported, to dispatch under `event_keys`."""

    event_keys: list[str]
    """The keys of the schedules the event starts runs of."""
    event: TriggerEvent
    """The event to dispatch."""
    type: Literal["event"] = "event"


@dataclass(frozen=True, kw_only=True)
class RevokedAccount:
    """An account that lost access with `provider`, such as a workspace that uninstalled the app."""

    provider: str
    """The provider whose connections hold the account's grants."""
    revocation: AccountRevocation
    """The account, and why its access ended."""
    type: Literal["revoked"] = "revoked"


SourceEvent: TypeAlias = ReportedEvent | RevokedAccount
"""What a provider's webhook reported: an event to dispatch under its keys, or an account that lost access."""


@dataclass(frozen=True, kw_only=True)
class SourceDelivery:
    """The answer to a webhook request and the events it carried."""

    response: SourceResponse
    events: list[SourceEvent] = field(default_factory=list)


class EventSource(Protocol):
    """Reads a provider's webhook requests into events, such as `slack_events()`. Pass one to `agent.receive_events()`.

    It verifies each request itself, answering one it can't verify with an error response and no events.
    """

    async def receive(self, request: SourceRequest | httpx.Request) -> SourceDelivery:
        """Verifies a webhook request and reads the events it carries.

        Args:
            request: The provider's request, as a `SourceRequest` or an `httpx.Request`.

        Returns:
            The answer to send the provider, and the events to dispatch or revoke.
        """
        ...


async def read_source_request(
    request: SourceRequest | httpx.Request,
) -> ReceivedRequest:
    """Reads a webhook request's headers and raw body, whichever shape it came in, for an `EventSource` to verify.

    Args:
        request: An `httpx.Request`, or the headers and raw body a server framework hands over.

    Returns:
        The request's headers and its body as text.
    """
    if isinstance(request, httpx.Request):
        body: str | bytes = await request.aread()
        headers = request.headers
    else:
        body = request.body
        headers = httpx.Headers(request.headers)

    return ReceivedRequest(
        headers=headers,
        body=body if isinstance(body, str) else body.decode(errors="replace"),
    )
