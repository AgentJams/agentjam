from collections.abc import Callable, Mapping
from dataclasses import dataclass, field, replace
from datetime import datetime, timedelta
from typing import Generic, TypeVar, Unpack
from urllib.parse import quote, urlencode

import httpx
from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel

from agentjam._connections import CredentialSource, OAuthConnection
from agentjam._errors import AgentJamError
from agentjam._models import WireModel
from agentjam._polling import (
    Polling,
    Watermark,
    compute_now,
    construct_interval_property,
    get_interval,
    log_error,
    parse_time,
    poll_schedule,
    truncate_summary,
)
from agentjam._presets import OAuthPlatform, OAuthPresetOptions, construct_oauth_preset
from agentjam._providers import (
    DEFAULT_TOKEN,
    OAuthEndpoints,
    OAuthProfile,
    ParsedTokens,
    TokenResponse,
    Tokens,
    construct_standard_profile,
    read_id_token_claims,
)
from agentjam._types import (
    Account,
    JsonObject,
    OnScheduleActive,
    Trigger,
    TriggerActivation,
    TriggerContext,
    TriggerEvent,
    TriggerSchedule,
)
from agentjam._utils import format_time
from agentjam._watermarks import MemoryWatermarkStore, WatermarkStore

MICROSOFT_ICON = '<svg viewBox="0 0 23 23"><path fill="#F25022" d="M1 1h10v10H1z"/><path fill="#7FBA00" d="M12 1h10v10H12z"/><path fill="#00A4EF" d="M1 12h10v10H1z"/><path fill="#FFB900" d="M12 12h10v10H12z"/></svg>'

GRAPH_RESOURCE = "https://graph.microsoft.com/"

IDENTITY_SCOPES = ("openid", "email", "offline_access")
"""The scopes every authorization asks for besides the skill's, so Microsoft names the account and issues a refresh token."""

OPENID_SCOPES = (*IDENTITY_SCOPES, "profile")
"""The OpenID scopes Microsoft grants without listing them in its token responses."""

IMPLIED_SCOPES: dict[str, list[str]] = {
    "mail.readwrite": ["mail.read"],
    "mail.readwrite.shared": ["mail.read.shared"],
    "calendars.readwrite": ["calendars.read"],
    "calendars.readwrite.shared": ["calendars.read.shared"],
    "contacts.readwrite": ["contacts.read"],
    "files.read.all": ["files.read"],
    "files.readwrite": ["files.read"],
    "files.readwrite.all": ["files.read.all", "files.readwrite", "files.read"],
    "sites.readwrite.all": ["sites.read.all"],
    "tasks.readwrite": ["tasks.read"],
    "notes.read.all": ["notes.read"],
    "notes.readwrite": ["notes.read"],
    "notes.readwrite.all": ["notes.read.all", "notes.readwrite", "notes.read"],
    "user.readwrite": ["user.read"],
    "user.read.all": ["user.readbasic.all"],
    "chat.read": ["chat.readbasic"],
    "chat.readwrite": ["chat.read", "chat.readbasic"],
}
"""Invariant: keys and values are canonical scopes, and each key maps to every scope it implies."""

GRAPH_API = "https://graph.microsoft.com/v1.0"

OUTLOOK_HEADERS = {"prefer": 'IdType="ImmutableId", outlook.timezone="UTC"'}
"""Asks Outlook for ids that survive moves between folders, and for times in UTC."""

MESSAGE_FIELDS = (
    "subject,from,bodyPreview,receivedDateTime,conversationId,hasAttachments,webLink"
)

EVENT_FIELDS = (
    "subject,organizer,start,end,location,isOnlineMeeting,createdDateTime,webLink"
)

EVENTS_PAGE_SIZE = 50

OVERLAP = timedelta(minutes=2)


class MicrosoftDateTime(WireModel):
    """A date and time with the time zone it's in, as Microsoft Graph sends them."""

    date_time: str
    time_zone: str


class MicrosoftEmailData(WireModel):
    """An email that arrived in a mail folder, as the `task.event.data` of an `email_received` run."""

    message_id: str
    """The message's immutable id, which stays the same when the message moves to another folder."""
    folder: str
    subject: str
    sender: str | None = Field(alias="from")
    """The sender's address, unless the message has no sender."""
    sender_name: str | None = Field(alias="fromName")
    preview: str
    received_at: str
    conversation_id: str
    has_attachments: bool
    url: str


class MicrosoftCalendarEventData(WireModel):
    """A new event in a human's calendar, as the `task.event.data` of a `calendar_event_created` run."""

    event_id: str
    """The event's immutable id, which stays the same when the event moves to another calendar."""
    subject: str
    organizer: str | None
    """The organizer's address, unless the event has no organizer."""
    start: MicrosoftDateTime
    """When the event starts, in UTC."""
    end: MicrosoftDateTime
    """When the event ends, in UTC."""
    location: str | None
    is_online_meeting: bool
    created_at: str
    url: str


class MicrosoftFileData(WireModel):
    """A file added or changed in a human's OneDrive, as the `task.event.data` of a `file_changed` run."""

    item_id: str
    name: str
    size: int
    mime_type: str | None
    modified_at: str
    modified_by: str | None
    """The display name of whoever last changed the file, if OneDrive knows it."""
    url: str


class GraphModel(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel)


class GraphAddress(GraphModel):
    name: str | None = None
    address: str | None = None


class GraphRecipient(GraphModel):
    email_address: GraphAddress | None = None


class GraphMessage(GraphModel):
    id: str
    removed: JsonObject | None = Field(default=None, alias="@removed")
    subject: str | None = None
    sender: GraphRecipient | None = Field(default=None, alias="from")
    body_preview: str = ""
    received_date_time: str = ""
    conversation_id: str = ""
    has_attachments: bool = False
    web_link: str = ""


class GraphLocation(GraphModel):
    display_name: str | None = None


class GraphEvent(GraphModel):
    id: str
    subject: str | None = None
    organizer: GraphRecipient | None = None
    start: MicrosoftDateTime
    end: MicrosoftDateTime
    location: GraphLocation | None = None
    is_online_meeting: bool = False
    created_date_time: str
    web_link: str


class GraphFile(GraphModel):
    mime_type: str | None = None


class GraphUser(GraphModel):
    display_name: str | None = None


class GraphIdentity(GraphModel):
    user: GraphUser | None = None


class GraphDriveItem(GraphModel):
    id: str
    name: str = ""
    size: int = 0
    file: GraphFile | None = None
    deleted: JsonObject | None = None
    last_modified_date_time: str
    last_modified_by: GraphIdentity | None = None
    web_url: str = ""


Item = TypeVar("Item", bound=BaseModel)


@dataclass(frozen=True, kw_only=True)
class GraphPage(Generic[Item]):
    items: list[Item]
    next_link: str | None
    delta_link: str | None


@dataclass(frozen=True, kw_only=True)
class DeltaFeed(Generic[Item]):
    """What a delta sync watches, and how its changes become events."""

    target: str
    """What the sync looks for, which failed polls report."""
    kind: type[Item]
    construct_start_link: Callable[[], str]
    """Builds the link of a sync that only sees changes from now on."""
    construct_event: Callable[[Item, str], TriggerEvent | None]
    headers: Mapping[str, str] = field(default_factory=dict)


def read_identity(body: TokenResponse) -> Account | None:
    claims = read_id_token_claims(body) or {}
    tid, oid = claims.get("tid"), claims.get("oid")
    if tid is None or oid is None:
        return None

    return Account(
        id=f"{tid}.{oid}", name=claims.get("preferred_username") or claims.get("email")
    )


# Invariant: requested and granted scopes are compared in canonical form, since Microsoft echoes them in another one.
def canonicalize_scope(scope: str) -> str:
    return scope.lower().removeprefix(GRAPH_RESOURCE)


def canonicalize_granted(granted: list[str]) -> list[str]:
    return list(dict.fromkeys([*map(canonicalize_scope, granted), *OPENID_SCOPES]))


def construct_microsoft_account_params(login_hint: str | None) -> dict[str, str]:
    hint = {"login_hint": login_hint} if login_hint is not None else {}

    return {"prompt": "select_account", **hint}


def construct_microsoft_profile(tenant: str = "common") -> OAuthProfile:
    """Builds how to run Microsoft's OAuth flow against `tenant`.

    That's `common` for both personal and work or school accounts, `organizations` or `consumers` for only one kind,
    or one directory's id or domain.

    Args:
        tenant: The directory the human signs in through.
    Returns:
        The profile.
    """
    authority = (
        f"https://login.microsoftonline.com/{quote(tenant, safe='')}/oauth2/v2.0"
    )
    standard_profile = construct_standard_profile(
        OAuthEndpoints(authorize=f"{authority}/authorize", token=f"{authority}/token")
    )

    def construct_authorize_params(scopes: dict[str, list[str]]) -> dict[str, str]:
        requested = dict.fromkeys([*scopes.get(DEFAULT_TOKEN, []), *IDENTITY_SCOPES])

        return standard_profile.construct_authorize_params(scopes) | {
            "scope": " ".join(requested)
        }

    def parse_tokens(
        body: TokenResponse, previous: Mapping[str, Tokens] | None
    ) -> ParsedTokens:
        parsed = standard_profile.parse_tokens(body, previous)
        granted = (parsed.scopes or {}).get(DEFAULT_TOKEN)
        scopes = (
            {DEFAULT_TOKEN: canonicalize_granted(granted)}
            if granted is not None
            else parsed.scopes
        )
        account = read_identity(body) or parsed.account

        return parsed.model_copy(update={"scopes": scopes, "account": account})

    return replace(
        standard_profile,
        implied_scopes=IMPLIED_SCOPES,
        lost_grant_errors=["invalid_grant", "interaction_required"],
        construct_authorize_params=construct_authorize_params,
        construct_account_params=construct_microsoft_account_params,
        parse_tokens=parse_tokens,
    )


microsoft_profile = construct_microsoft_profile()
"""How to run Microsoft's OAuth flow for personal and work or school accounts alike.

Every authorization also asks for `openid`, `email` and `offline_access`, so the account is the human's directory and
object id, named by their sign-in address, and the grant keeps working between tasks. Microsoft has no endpoint that
revokes a grant, so revoking forgets it.
"""


def microsoft_connection(
    *,
    scopes: list[str],
    tenant: str = "common",
    **options: Unpack[OAuthPresetOptions],
) -> OAuthConnection:
    """Connects a skill to a human's Microsoft account, whose one consent covers every Microsoft Graph scope.

    That includes Outlook's, OneDrive's and Teams'. The client settings left out are read from `MICROSOFT_CLIENT_ID`,
    `MICROSOFT_CLIENT_SECRET` and `MICROSOFT_REDIRECT_URI`.

    Args:
        scopes: The Microsoft Graph scopes to request, such as `Mail.ReadWrite`.
        tenant: Who can connect: `common` for work, school and personal accounts, `organizations` for work and school
            accounts, `consumers` for personal accounts, or one directory's id or domain.
        **options: The client settings that override the environment's.
    Returns:
        A connection to list in a skill's `connections`.
    Raises:
        AgentJamError: If a scope is a `.default` scope, or a client setting is neither passed nor set in the environment.
    """
    requested = [canonicalize_scope(scope) for scope in scopes]
    if any(scope.endswith(".default") for scope in requested):
        raise AgentJamError(
            "The microsoft connection can't tell whether a .default scope was granted, so list each scope the skill needs"
        )

    platform = OAuthPlatform(
        provider="microsoft",
        profile=construct_microsoft_profile(tenant),
        prefix="MICROSOFT",
        label="Microsoft",
        icon=MICROSOFT_ICON,
    )

    return construct_oauth_preset(platform, requested, options)


async def read_microsoft_account(
    context: TriggerContext, connection: CredentialSource
) -> Account:
    connected = await context.account(connection)
    if connected is None:
        raise AgentJamError(
            "The schedule has no Microsoft account connected, so it can't watch Microsoft 365"
        )

    return connected


async def request_graph(
    token: str, link: str, headers: Mapping[str, str] | None = None
) -> httpx.Response:
    async with httpx.AsyncClient() as client:
        return await client.get(
            link,
            headers={
                **(headers or {}),
                "accept": "application/json",
                "authorization": f"Bearer {token}",
            },
        )


def read_graph_page(response: httpx.Response, kind: type[Item]) -> GraphPage[Item]:
    if not response.is_success:
        raise AgentJamError(
            f"Microsoft Graph answered {response.status_code} for {response.url.path}: {response.text}"
        )

    body = response.json()

    return GraphPage(
        items=[kind.model_validate(item) for item in body["value"]],
        next_link=body.get("@odata.nextLink"),
        delta_link=body.get("@odata.deltaLink"),
    )


def watch_delta(
    polling: Polling, read_feed: Callable[[TriggerSchedule], DeltaFeed[Item]]
) -> OnScheduleActive:
    """Follows a delta sync from the link its watermark holds, firing each change, and starts it over once Graph expires it."""

    async def activate(
        schedule: TriggerSchedule, context: TriggerContext
    ) -> TriggerActivation:
        account = await read_microsoft_account(context, polling.connection)
        feed = read_feed(schedule)

        async def poll(watermark: Watermark) -> None:
            link: str | None = watermark.current["link"]

            while link is not None:
                token = await context.credentials(polling.connection)
                response = await request_graph(token, link, feed.headers)

                if response.status_code == 410:
                    await watermark.advance(link=feed.construct_start_link())
                    raise AgentJamError(
                        "Microsoft Graph expired the sync, so it starts over from now"
                    )

                page = read_graph_page(response, feed.kind)

                for item in page.items:
                    event = feed.construct_event(item, account.id)
                    if event is not None:
                        await context.fire(event)

                link = page.next_link
                await watermark.advance(
                    link=link or page.delta_link or watermark.current["link"]
                )

        stop = await poll_schedule(
            schedule=schedule,
            watermarks=polling.watermarks,
            initial={"link": feed.construct_start_link()},
            interval_minutes=get_interval(schedule, polling),
            target=feed.target,
            on_error=polling.on_error,
            poll=poll,
        )

        return TriggerActivation(stop=stop)

    return activate


def construct_email_event(
    account_id: str, folder: str, message: GraphMessage
) -> TriggerEvent:
    sender = message.sender.email_address if message.sender else None
    data = MicrosoftEmailData(
        message_id=message.id,
        folder=folder,
        subject=message.subject or "",
        sender=sender.address if sender else None,
        sender_name=sender.name if sender else None,
        preview=message.body_preview,
        received_at=message.received_date_time,
        conversation_id=message.conversation_id,
        has_attachments=message.has_attachments,
        url=message.web_link,
    )
    author = data.sender_name or data.sender or "an unknown sender"

    return TriggerEvent(
        id=f"microsoft:{account_id}:email:{message.id}",
        summary=truncate_summary(f"New email from {author}: {data.subject}"),
        data=data.model_dump(mode="json"),
    )


def read_email_feed(schedule: TriggerSchedule) -> DeltaFeed[GraphMessage]:
    folder = schedule.config.get("folder") or "inbox"

    def construct_start_link() -> str:
        query = urlencode(
            {
                "changeType": "created",
                "$filter": f"receivedDateTime ge {compute_now()}",
                "$select": MESSAGE_FIELDS,
            }
        )

        return f"{GRAPH_API}/me/mailFolders/{quote(folder, safe='')}/messages/delta?{query}"

    def construct_event(message: GraphMessage, account_id: str) -> TriggerEvent | None:
        if message.removed is not None:
            return None

        return construct_email_event(account_id, folder, message)

    return DeltaFeed(
        target=f"the {folder} mail folder for new email",
        kind=GraphMessage,
        construct_start_link=construct_start_link,
        construct_event=construct_event,
        headers=OUTLOOK_HEADERS,
    )


def construct_file_event(account_id: str, item: GraphDriveItem) -> TriggerEvent:
    data = MicrosoftFileData(
        item_id=item.id,
        name=item.name,
        size=item.size,
        mime_type=item.file.mime_type if item.file else None,
        modified_at=item.last_modified_date_time,
        modified_by=(
            item.last_modified_by.user.display_name
            if item.last_modified_by and item.last_modified_by.user
            else None
        ),
        url=item.web_url,
    )

    return TriggerEvent(
        id=f"microsoft:{account_id}:file:{item.id}:{item.last_modified_date_time}",
        summary=truncate_summary(f"File changed in OneDrive: {data.name}"),
        data=data.model_dump(mode="json"),
    )


def construct_changed_file_event(
    item: GraphDriveItem, account_id: str
) -> TriggerEvent | None:
    if item.file is None or item.deleted is not None:
        return None

    return construct_file_event(account_id, item)


def read_file_feed(_: TriggerSchedule) -> DeltaFeed[GraphDriveItem]:
    return DeltaFeed(
        target="OneDrive for changed files",
        kind=GraphDriveItem,
        construct_start_link=lambda: f"{GRAPH_API}/me/drive/root/delta?token=latest",
        construct_event=construct_changed_file_event,
    )


def construct_calendar_event(account_id: str, event: GraphEvent) -> TriggerEvent:
    organizer = event.organizer.email_address if event.organizer else None
    data = MicrosoftCalendarEventData(
        event_id=event.id,
        subject=event.subject or "",
        organizer=organizer.address if organizer else None,
        start=event.start,
        end=event.end,
        location=(event.location.display_name if event.location else None) or None,
        is_online_meeting=event.is_online_meeting,
        created_at=event.created_date_time,
        url=event.web_link,
    )

    return TriggerEvent(
        id=f"microsoft:{account_id}:event:{event.id}",
        summary=truncate_summary(f"New calendar event: {data.subject}"),
        data=data.model_dump(mode="json"),
    )


async def list_events_created_after(
    token: str, created_after: datetime
) -> list[GraphEvent]:
    query = urlencode(
        {
            "$filter": f"createdDateTime gt {format_time(created_after)}",
            "$orderby": "createdDateTime",
            "$select": EVENT_FIELDS,
            "$top": EVENTS_PAGE_SIZE,
        }
    )
    events: list[GraphEvent] = []
    link: str | None = f"{GRAPH_API}/me/events?{query}"

    while link is not None:
        response = await request_graph(token, link, OUTLOOK_HEADERS)
        page = read_graph_page(response, GraphEvent)
        events.extend(page.items)
        link = page.next_link

    return events


def watch_calendar(polling: Polling) -> OnScheduleActive:
    async def activate(
        schedule: TriggerSchedule, context: TriggerContext
    ) -> TriggerActivation:
        account = await read_microsoft_account(context, polling.connection)

        async def poll(watermark: Watermark) -> None:
            started_at = compute_now()
            since = parse_time(watermark.current["since"])
            checked_at = parse_time(watermark.current["checkedAt"])

            events = await list_events_created_after(
                await context.credentials(polling.connection),
                max(since, checked_at - OVERLAP),
            )
            for event in events:
                if parse_time(event.created_date_time) > since:
                    await context.fire(construct_calendar_event(account.id, event))

            await watermark.advance(checkedAt=started_at)

        now = compute_now()
        stop = await poll_schedule(
            schedule=schedule,
            watermarks=polling.watermarks,
            initial={"since": now, "checkedAt": now},
            interval_minutes=get_interval(schedule, polling),
            target="the calendar for new events",
            on_error=polling.on_error,
            poll=poll,
        )

        return TriggerActivation(stop=stop)

    return activate


def microsoft_triggers(
    connection: CredentialSource,
    *,
    watermarks: WatermarkStore | None = None,
    poll_interval_minutes: float = 1,
    on_error: Callable[[Exception], None] = log_error,
) -> dict[str, Trigger]:
    """Triggers that run a schedule on a human's Microsoft 365 activity, for a skill whose connections include `connection`.

    Each schedule polls Microsoft Graph with its token from where `watermarks` says it left off, and only sees what
    happens after it first activates. `email_received` needs the `Mail.Read` scope, `calendar_event_created` needs
    `Calendars.Read`, and `file_changed` needs `Files.Read`.

    Args:
        connection: The skill's Microsoft connection.
        watermarks: Where polls keep each schedule's progress. Defaults to a `MemoryWatermarkStore`, which forgets it on exit.
        poll_interval_minutes: How often a schedule that doesn't set `pollIntervalMinutes` polls Microsoft Graph.
        on_error: Handles a failed poll, which is tried again at the next interval. Defaults to logging it.

    Returns:
        The `email_received`, `calendar_event_created` and `file_changed` triggers, for a skill's `triggers`.
    """
    polling = Polling(
        connection=connection,
        watermarks=watermarks if watermarks is not None else MemoryWatermarkStore(),
        poll_interval_minutes=poll_interval_minutes,
        on_error=on_error,
    )

    return {
        "email_received": Trigger(
            description="An email arrives in the human's Outlook inbox, or in one mail folder when `folder` is set",
            config={
                "type": "object",
                "properties": {
                    "folder": {
                        "type": "string",
                        "minLength": 1,
                        "description": "The mail folder to watch, as a well-known name such as archive or a folder's id. Defaults to inbox",
                    },
                    "pollIntervalMinutes": construct_interval_property("new email"),
                },
            },
            event=MicrosoftEmailData,
            on_schedule_active=watch_delta(polling, read_email_feed),
        ),
        "calendar_event_created": Trigger(
            description="An event is added to the human's Outlook calendar, including invitations they receive",
            config={
                "type": "object",
                "properties": {
                    "pollIntervalMinutes": construct_interval_property("new events"),
                },
            },
            event=MicrosoftCalendarEventData,
            on_schedule_active=watch_calendar(polling),
        ),
        "file_changed": Trigger(
            description="A file is added or changed in the human's OneDrive",
            config={
                "type": "object",
                "properties": {
                    "pollIntervalMinutes": construct_interval_property("changed files"),
                },
            },
            event=MicrosoftFileData,
            on_schedule_active=watch_delta(polling, read_file_feed),
        ),
    }
