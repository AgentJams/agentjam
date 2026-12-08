from collections.abc import AsyncIterator, Callable, Iterator
from datetime import datetime, timedelta

import httpx
import pytest
import respx

from agentjam import Account
from agentjam._errors import AgentJamError
from agentjam._types import JsonObject, TriggerEvent
from agentjam._watermarks import MemoryWatermarkStore
from agentjam.microsoft import microsoft_triggers
from tests.helpers import assert_events_parsed
from tests.sources import AccountSource
from tests.webhooks import (
    START,
    Activations,
    FakeContext,
    PollClock,
    compute_minutes_in,
    travel_polls,
)

GRAPH = "https://graph.microsoft.com/v1.0"

PAGE_SIZE = 2

MICROSOFT_ACCOUNT = AccountSource(
    "microsoft",
    ["mail.read", "calendars.read", "files.read"],
    Account(id="oid-1"),
    "graph-token",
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


def construct_context() -> FakeContext:
    return FakeContext(Account(id="oid-1", name="alice@contoso.com"))


def construct_message(id: str, received_minutes: float) -> JsonObject:
    return {
        "id": id,
        "subject": f"Invoice {id}",
        "from": {"emailAddress": {"name": "Bob", "address": "bob@contoso.com"}},
        "bodyPreview": "Please find attached",
        "receivedDateTime": compute_minutes_in(received_minutes),
        "conversationId": f"conversation-{id}",
        "hasAttachments": True,
        "webLink": f"https://outlook.office365.com/owa/?ItemID={id}",
    }


def construct_event(id: str, created_minutes: float) -> JsonObject:
    return {
        "id": id,
        "subject": f"Sync {id}",
        "organizer": {"emailAddress": {"name": "Bob", "address": "bob@contoso.com"}},
        "start": {"dateTime": "2026-03-03T10:00:00.0000000", "timeZone": "UTC"},
        "end": {"dateTime": "2026-03-03T10:30:00.0000000", "timeZone": "UTC"},
        "location": {"displayName": ""},
        "isOnlineMeeting": True,
        "createdDateTime": compute_minutes_in(created_minutes),
        "webLink": f"https://outlook.office365.com/calendar/item/{id}",
    }


def construct_file(id: str, modified_minutes: float) -> JsonObject:
    return {
        "id": id,
        "name": f"{id}.docx",
        "size": 2048,
        "file": {"mimeType": "application/msword"},
        "lastModifiedDateTime": compute_minutes_in(modified_minutes),
        "lastModifiedBy": {"user": {"displayName": "Bob"}},
        "webUrl": f"https://contoso-my.sharepoint.com/{id}.docx",
    }


class FakeGraph:
    """Microsoft Graph for one human, paging `PAGE_SIZE` items at a time.

    Delta links hold how many changes they've seen, so a sync resumed from one sees only the changes after it.
    """

    def __init__(self) -> None:
        self.messages: list[JsonObject] = []
        self.files: list[JsonObject] = []
        self.events: list[JsonObject] = []
        self.failures: list[httpx.Response] = []
        self.requests: list[httpx.Request] = []

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if self.failures:
            return self.failures.pop(0)

        path = request.url.path
        if path.endswith("/messages/delta"):
            return self.answer_mail(request.url)
        if path == "/v1.0/me/drive/root/delta":
            return self.answer_drive(request.url)
        if path == "/v1.0/me/events":
            return self.answer_events(request.url)

        return httpx.Response(404, text="Not Found")

    def answer_page(
        self,
        items: list[JsonObject],
        offset: int,
        link_to: Callable[[int], str],
        delta_link: str | None = None,
    ) -> httpx.Response:
        following = offset + PAGE_SIZE
        links = (
            {"@odata.nextLink": link_to(following)}
            if following < len(items)
            else {"@odata.deltaLink": delta_link}
            if delta_link
            else {}
        )

        return httpx.Response(200, json={"value": items[offset:following], **links})

    def answer_delta(
        self, items: list[JsonObject], base: str, start: int
    ) -> httpx.Response:
        return self.answer_page(
            items,
            start,
            lambda offset: f"{base}?$skiptoken={offset}",
            f"{base}?$deltatoken={len(items)}",
        )

    def answer_mail(self, url: httpx.URL) -> httpx.Response:
        base = f"{GRAPH}{url.path.removeprefix('/v1.0')}"
        token = url.params.get("$skiptoken") or url.params.get("$deltatoken")
        if token is not None:
            return self.answer_delta(self.messages, base, int(token))

        received_after = datetime.fromisoformat(
            url.params["$filter"].removeprefix("receivedDateTime ge ")
        )
        start = next(
            (
                index
                for index, message in enumerate(self.messages)
                if "receivedDateTime" in message
                and datetime.fromisoformat(message["receivedDateTime"])
                >= received_after
            ),
            len(self.messages),
        )

        return self.answer_delta(self.messages, base, start)

    def answer_drive(self, url: httpx.URL) -> httpx.Response:
        base = f"{GRAPH}/me/drive/root/delta"
        token = url.params["token"]
        if token == "latest":
            return httpx.Response(
                200,
                json={
                    "value": [],
                    "@odata.deltaLink": f"{base}?token={len(self.files)}",
                },
            )

        return self.answer_page(
            self.files,
            int(token),
            lambda offset: f"{base}?token={offset}",
            f"{base}?token={len(self.files)}",
        )

    def answer_events(self, url: httpx.URL) -> httpx.Response:
        created_after = datetime.fromisoformat(
            url.params["$filter"].removeprefix("createdDateTime gt ")
        )
        created = sorted(
            (
                event
                for event in self.events
                if datetime.fromisoformat(event["createdDateTime"]) > created_after
            ),
            key=lambda event: event["createdDateTime"],
        )

        return self.answer_page(
            created,
            int(url.params.get("$skiptoken", 0)),
            lambda offset: str(url.copy_set_param("$skiptoken", offset)),
        )

    def list_urls(self) -> list[httpx.URL]:
        return [request.url for request in self.requests]


@pytest.fixture
def graph() -> Iterator[FakeGraph]:
    fake = FakeGraph()

    with respx.mock() as router:
        router.route(host="graph.microsoft.com").mock(side_effect=fake.handle)
        yield fake


async def test_fires_each_email_that_arrives_in_the_inbox_after_the_schedule_starts(
    graph: FakeGraph, activations: Activations, clock: PollClock
) -> None:
    context = construct_context()
    graph.messages.append(construct_message("m0", -5))
    trigger = microsoft_triggers(MICROSOFT_ACCOUNT)["email_received"]
    await activations.activate(trigger, {}, context)

    graph.messages.extend(
        [
            construct_message("m1", 0.2),
            {"id": "m0", "@removed": {"reason": "deleted"}},
            construct_message("m2", 0.5),
        ]
    )
    await clock.advance(1)

    first = graph.requests[0]
    assert first.url.path == "/v1.0/me/mailFolders/inbox/messages/delta"
    assert first.url.params["changeType"] == "created"
    assert first.url.params["$filter"] == f"receivedDateTime ge {compute_minutes_in(0)}"
    assert first.headers["prefer"] == 'IdType="ImmutableId", outlook.timezone="UTC"'
    assert first.headers["authorization"] == "Bearer token"
    assert context.fired[0] == TriggerEvent(
        id="microsoft:oid-1:email:m1",
        summary="New email from Bob: Invoice m1",
        data={
            "messageId": "m1",
            "folder": "inbox",
            "subject": "Invoice m1",
            "from": "bob@contoso.com",
            "fromName": "Bob",
            "preview": "Please find attached",
            "receivedAt": compute_minutes_in(0.2),
            "conversationId": "conversation-m1",
            "hasAttachments": True,
            "url": "https://outlook.office365.com/owa/?ItemID=m1",
        },
    )
    assert [event.id for event in context.fired] == [
        "microsoft:oid-1:email:m1",
        "microsoft:oid-1:email:m2",
    ]
    assert_events_parsed(trigger, context.fired)


async def test_watches_the_mail_folder_the_schedule_names(
    graph: FakeGraph, activations: Activations
) -> None:
    await activations.activate(
        microsoft_triggers(MICROSOFT_ACCOUNT)["email_received"],
        {"folder": "archive"},
        construct_context(),
    )

    assert graph.requests[0].url.path == "/v1.0/me/mailFolders/archive/messages/delta"


async def test_resumes_from_the_delta_link_of_the_session_that_last_watched_the_schedule(
    graph: FakeGraph, activations: Activations, clock: PollClock
) -> None:
    watermarks = MemoryWatermarkStore()
    context = construct_context()
    trigger = microsoft_triggers(MICROSOFT_ACCOUNT, watermarks=watermarks)[
        "email_received"
    ]
    first = await activations.activate(trigger, {}, construct_context())
    graph.messages.append(construct_message("m1", 0.5))
    await clock.advance(1)
    await activations.stop(first, "handover")

    graph.messages.append(construct_message("m2", 3))
    clock.set_time(START + timedelta(minutes=10))
    await activations.activate(trigger, {}, context)

    assert graph.requests[-1].url.params["$deltatoken"] == "1"
    assert [event.id for event in context.fired] == ["microsoft:oid-1:email:m2"]
    assert await watermarks.get("alice/s1") == {
        "link": f"{GRAPH}/me/mailFolders/inbox/messages/delta?$deltatoken=2"
    }


async def test_starts_the_sync_over_from_now_once_graph_expires_it(
    graph: FakeGraph, activations: Activations, clock: PollClock
) -> None:
    errors: list[Exception] = []
    context = construct_context()
    trigger = microsoft_triggers(MICROSOFT_ACCOUNT, on_error=errors.append)[
        "email_received"
    ]
    await activations.activate(trigger, {}, context)
    graph.failures.append(httpx.Response(410, text="Sync state not found"))

    await clock.advance(1)
    graph.messages.append(construct_message("m1", 1.5))
    await clock.advance(1)

    assert [str(error) for error in errors] == [
        "Couldn't check the inbox mail folder for new email: Microsoft Graph expired the sync, so it starts over from now"
    ]
    assert graph.requests[-1].url.params["$filter"] == (
        f"receivedDateTime ge {compute_minutes_in(1)}"
    )
    assert [event.id for event in context.fired] == ["microsoft:oid-1:email:m1"]


async def test_reports_a_failed_poll_and_keeps_the_delta_link(
    graph: FakeGraph, activations: Activations
) -> None:
    errors: list[Exception] = []
    watermarks = MemoryWatermarkStore()
    graph.failures.append(httpx.Response(401, text="InvalidAuthenticationToken"))
    trigger = microsoft_triggers(
        MICROSOFT_ACCOUNT, on_error=errors.append, watermarks=watermarks
    )["email_received"]

    await activations.activate(trigger, {}, construct_context())

    [failure] = errors
    assert isinstance(failure, AgentJamError)
    assert str(failure) == (
        "Couldn't check the inbox mail folder for new email: Microsoft Graph answered 401 for "
        "/v1.0/me/mailFolders/inbox/messages/delta: InvalidAuthenticationToken"
    )
    stored = await watermarks.get("alice/s1")
    assert stored is not None
    assert "changeType=created" in stored["link"]


async def test_refuses_a_schedule_without_a_connected_microsoft_account(
    activations: Activations,
) -> None:
    trigger = microsoft_triggers(MICROSOFT_ACCOUNT)["email_received"]

    with pytest.raises(AgentJamError, match="no Microsoft account connected"):
        await activations.activate(trigger, {}, FakeContext())


async def test_fires_the_calendar_events_created_since_the_schedule_started_oldest_first(
    graph: FakeGraph, activations: Activations, clock: PollClock
) -> None:
    context = construct_context()
    graph.events.append(construct_event("e0", -10))
    trigger = microsoft_triggers(MICROSOFT_ACCOUNT)["calendar_event_created"]
    await activations.activate(trigger, {}, context)

    graph.events.extend(
        [
            construct_event("e3", 0.7),
            construct_event("e1", 0.2),
            construct_event("e2", 0.5),
        ]
    )
    await clock.advance(1)

    assert graph.requests[-1].url.params["$orderby"] == "createdDateTime"
    assert 'outlook.timezone="UTC"' in graph.requests[-1].headers["prefer"]
    assert context.fired[0] == TriggerEvent(
        id="microsoft:oid-1:event:e1",
        summary="New calendar event: Sync e1",
        data={
            "eventId": "e1",
            "subject": "Sync e1",
            "organizer": "bob@contoso.com",
            "start": {"dateTime": "2026-03-03T10:00:00.0000000", "timeZone": "UTC"},
            "end": {"dateTime": "2026-03-03T10:30:00.0000000", "timeZone": "UTC"},
            "location": None,
            "isOnlineMeeting": True,
            "createdAt": compute_minutes_in(0.2),
            "url": "https://outlook.office365.com/calendar/item/e1",
        },
    )
    assert [event.id for event in context.fired] == [
        "microsoft:oid-1:event:e1",
        "microsoft:oid-1:event:e2",
        "microsoft:oid-1:event:e3",
    ]
    assert_events_parsed(trigger, context.fired)


async def test_looks_back_two_minutes_before_the_last_calendar_check(
    graph: FakeGraph, activations: Activations, clock: PollClock
) -> None:
    await activations.activate(
        microsoft_triggers(MICROSOFT_ACCOUNT)["calendar_event_created"],
        {},
        construct_context(),
    )

    await clock.advance(5)

    assert [
        url.params["$filter"].removeprefix("createdDateTime gt ")
        for url in graph.list_urls()
    ] == [compute_minutes_in(minutes) for minutes in [0, 0, 0, 0, 1, 2]]


async def test_fires_each_file_changed_after_the_schedule_starts_leaving_out_folders_and_deletions(
    graph: FakeGraph, activations: Activations, clock: PollClock
) -> None:
    context = construct_context()
    graph.files.append(construct_file("old", -10))
    trigger = microsoft_triggers(MICROSOFT_ACCOUNT)["file_changed"]
    await activations.activate(trigger, {}, context)

    graph.files.extend(
        [
            {
                "id": "folder",
                "name": "Reports",
                "folder": {},
                "lastModifiedDateTime": compute_minutes_in(0.1),
            },
            construct_file("report", 0.2),
            {
                "id": "gone",
                "deleted": {},
                "lastModifiedDateTime": compute_minutes_in(0.3),
            },
            construct_file("report", 0.6),
        ]
    )
    await clock.advance(1)

    assert graph.requests[0].url.params["token"] == "latest"
    assert context.fired[0] == TriggerEvent(
        id=f"microsoft:oid-1:file:report:{compute_minutes_in(0.2)}",
        summary="File changed in OneDrive: report.docx",
        data={
            "itemId": "report",
            "name": "report.docx",
            "size": 2048,
            "mimeType": "application/msword",
            "modifiedAt": compute_minutes_in(0.2),
            "modifiedBy": "Bob",
            "url": "https://contoso-my.sharepoint.com/report.docx",
        },
    )
    assert [event.id for event in context.fired] == [
        f"microsoft:oid-1:file:report:{compute_minutes_in(0.2)}",
        f"microsoft:oid-1:file:report:{compute_minutes_in(0.6)}",
    ]
    assert_events_parsed(trigger, context.fired)
