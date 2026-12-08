from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Literal, TypeAlias, TypeGuard

from agentjam._connections import CredentialSource
from agentjam._errors import AgentJamError
from agentjam._events import (
    MAX_EVENT_KEY_LENGTH,
    ReportedEvent,
    SourceEvent,
    fit_largest_fields,
)
from agentjam._models import WireModel
from agentjam._polling import truncate_summary
from agentjam._types import (
    Account,
    JsonObject,
    JsonSchema,
    Trigger,
    TriggerActivation,
    TriggerContext,
    TriggerEvent,
    TriggerSchedule,
)

SlackEvent: TypeAlias = dict[str, Any]
"""An event from Slack's Events API, such as a `message`, as the request's `event` field holds it."""

SlackEventName = Literal[
    "app_home_opened",
    "assistant_thread_started",
    "assistant_thread_context_changed",
    "channel_archive",
    "channel_created",
    "channel_deleted",
    "channel_id_changed",
    "channel_left",
    "channel_rename",
    "channel_shared",
    "channel_unarchive",
    "channel_unshared",
    "emoji_changed",
    "file_change",
    "file_created",
    "file_deleted",
    "file_public",
    "file_shared",
    "file_unshared",
    "group_archive",
    "group_deleted",
    "group_left",
    "group_rename",
    "group_unarchive",
    "link_shared",
    "member_joined_channel",
    "member_left_channel",
    "message_changed",
    "message_deleted",
    "pin_added",
    "pin_removed",
    "reaction_added",
    "reaction_removed",
    "subteam_created",
    "subteam_members_changed",
    "subteam_self_added",
    "subteam_self_removed",
    "subteam_updated",
    "team_domain_change",
    "team_join",
    "team_rename",
    "user_change",
    "user_huddle_changed",
    "user_profile_changed",
    "user_status_changed",
]
"""A Slack event type `slack_triggers` has a trigger for, or the subtype of a message edit or deletion."""

FieldReader: TypeAlias = Callable[[JsonObject], str | None]


@dataclass(frozen=True)
class SlackEventSpec:
    description: str
    channel: FieldReader | None = None
    """Reads the channel the event happened in, for event types that happen in one."""
    actor: Callable[[SlackEvent], JsonObject] | None = None
    """Reads what names who caused the event, when the event itself doesn't."""


class SlackEventData(WireModel):
    """A Slack event, as the `task.event.data` of a run of one of the event type triggers `slack_triggers()` returns."""

    type: SlackEventName
    """The event's type, or the subtype of a message edit or deletion, such as `reaction_added` or `message_changed`."""
    event_id: str
    """Slack's id for the event."""
    account: str
    """The workspace that installed the app, or its organization for an organization-wide install."""
    channel: str | None
    user: str | None
    """The user who caused the event, such as the one who reacted or edited the message."""
    event: JsonObject
    """The event as Slack sent it."""
    omitted: list[str] | None = None
    """The fields of `event` left out, largest first, to fit an event's size limit."""


def read_object(value: object) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def read_id(value: object) -> str | None:
    """Reads the id `value` is, or names as its `id`, as Slack gives users and channels either way."""
    if isinstance(value, str):
        return value

    id = read_object(value).get("id")

    return id if isinstance(id, str) else None


def read_field(*path: str) -> FieldReader:
    """Reads the id at `path` in what an event or interaction carries."""

    def read(value: JsonObject) -> str | None:
        field: object = value
        for key in path:
            field = read_object(field).get(key)

        return read_id(field)

    return read


read_channel = read_field("channel")

read_channel_id = read_field("channel_id")

read_item_channel = read_field("item", "channel")

read_thread_channel = read_field("assistant_thread", "channel_id")


SLACK_EVENT_TYPES: dict[SlackEventName, SlackEventSpec] = {
    "app_home_opened": SlackEventSpec("Someone opens the app's App Home"),
    "assistant_thread_started": SlackEventSpec(
        "Someone starts a thread with the app's AI assistant",
        channel=read_thread_channel,
    ),
    "assistant_thread_context_changed": SlackEventSpec(
        "The channel someone has open beside a thread with the app's AI assistant changes",
        channel=read_thread_channel,
    ),
    "channel_archive": SlackEventSpec(
        "A public channel is archived", channel=read_channel
    ),
    "channel_created": SlackEventSpec(
        "A public channel is created", channel=read_channel
    ),
    "channel_deleted": SlackEventSpec(
        "A public channel is deleted", channel=read_channel
    ),
    "channel_id_changed": SlackEventSpec(
        "A channel's id changes, such as when it moves to another workspace",
        channel=read_field("new_channel_id"),
    ),
    "channel_left": SlackEventSpec(
        "The app is removed from a public channel", channel=read_channel
    ),
    "channel_rename": SlackEventSpec(
        "A public channel is renamed", channel=read_channel
    ),
    "channel_shared": SlackEventSpec(
        "A channel the app is in is shared with another workspace", channel=read_channel
    ),
    "channel_unarchive": SlackEventSpec(
        "A public channel is unarchived", channel=read_channel
    ),
    "channel_unshared": SlackEventSpec(
        "A channel the app is in stops being shared with another workspace",
        channel=read_channel,
    ),
    "emoji_changed": SlackEventSpec("A custom emoji is added, removed, or renamed"),
    "file_change": SlackEventSpec("A file is changed"),
    "file_created": SlackEventSpec("A file is created"),
    "file_deleted": SlackEventSpec("A file is deleted"),
    "file_public": SlackEventSpec("A file is made public"),
    "file_shared": SlackEventSpec(
        "A file is shared in a channel the app is in", channel=read_channel_id
    ),
    "file_unshared": SlackEventSpec("A file is unshared"),
    "group_archive": SlackEventSpec(
        "A private channel the app is in is archived", channel=read_channel
    ),
    "group_deleted": SlackEventSpec(
        "A private channel the app is in is deleted", channel=read_channel
    ),
    "group_left": SlackEventSpec(
        "The app is removed from a private channel", channel=read_channel
    ),
    "group_rename": SlackEventSpec(
        "A private channel the app is in is renamed", channel=read_channel
    ),
    "group_unarchive": SlackEventSpec(
        "A private channel the app is in is unarchived", channel=read_channel
    ),
    "link_shared": SlackEventSpec(
        "A message shares a link to one of the app's unfurl domains",
        channel=read_channel,
    ),
    "member_joined_channel": SlackEventSpec(
        "Someone joins a channel the app is in", channel=read_channel
    ),
    "member_left_channel": SlackEventSpec(
        "Someone leaves a channel the app is in", channel=read_channel
    ),
    "message_changed": SlackEventSpec(
        description="A message is edited in a channel the app is in",
        channel=read_channel,
        actor=lambda event: read_object(event.get("message")),
    ),
    "message_deleted": SlackEventSpec(
        description="A message is deleted in a channel the app is in",
        channel=read_channel,
        actor=lambda event: read_object(event.get("previous_message")),
    ),
    "pin_added": SlackEventSpec(
        "An item is pinned in a channel the app is in", channel=read_channel_id
    ),
    "pin_removed": SlackEventSpec(
        "An item is unpinned in a channel the app is in", channel=read_channel_id
    ),
    "reaction_added": SlackEventSpec(
        "Someone adds an emoji reaction to an item the app can see",
        channel=read_item_channel,
    ),
    "reaction_removed": SlackEventSpec(
        "Someone removes an emoji reaction from an item the app can see",
        channel=read_item_channel,
    ),
    "subteam_created": SlackEventSpec("A user group is created"),
    "subteam_members_changed": SlackEventSpec("The members of a user group change"),
    "subteam_self_added": SlackEventSpec("The app is added to a user group"),
    "subteam_self_removed": SlackEventSpec("The app is removed from a user group"),
    "subteam_updated": SlackEventSpec("A user group is updated"),
    "team_domain_change": SlackEventSpec("The workspace's domain changes"),
    "team_join": SlackEventSpec("Someone joins the workspace"),
    "team_rename": SlackEventSpec("The workspace is renamed"),
    "user_change": SlackEventSpec("A member's data changes"),
    "user_huddle_changed": SlackEventSpec("A member's huddle status changes"),
    "user_profile_changed": SlackEventSpec("A member's profile changes"),
    "user_status_changed": SlackEventSpec("A member's status changes"),
}

CHANNEL_PROPERTY: JsonSchema = {
    "type": "string",
    "description": "The id of the channel to watch, such as C0123ABCD. Leave it out to watch every channel the app is in.",
}

CHANNEL_CONFIG: JsonSchema = {
    "type": "object",
    "properties": {"channel": CHANNEL_PROPERTY},
}


def construct_slack_key(account: str, kind: str, scope: str | None = None) -> str:
    return (
        f"slack:{account}:{kind}"
        if scope is None
        else f"slack:{account}:{kind}:{scope}"
    )


def read_request_account(request: JsonObject) -> str | None:
    """Reads the workspace that installed the app, or its organization for an organization-wide install."""
    authorizations = request.get("authorizations") or [{}]
    is_enterprise = read_object(authorizations[0]).get("is_enterprise_install")
    account = request.get("enterprise_id" if is_enterprise else "team_id")

    return account if isinstance(account, str) else None


def is_own_message(request: JsonObject, sender: JsonObject) -> bool:
    """Whether the app itself sent a message or caused an event, so it doesn't run on its own actions."""
    authorizations = [
        read_object(granted) for granted in request.get("authorizations") or []
    ]
    is_own_bot = sender.get("bot_id") is not None and sender.get(
        "app_id"
    ) == request.get("api_app_id")

    return is_own_bot or any(
        granted.get("is_bot") and granted.get("user_id") == sender.get("user")
        for granted in authorizations
    )


async def read_slack_account(
    context: TriggerContext, connection: CredentialSource
) -> Account:
    connected = await context.account(connection)
    if connected is None:
        raise AgentJamError(
            "The schedule has no Slack account connected, so it can't watch Slack"
        )

    return connected


def read_schedule_channel(schedule: TriggerSchedule) -> str | None:
    channel = schedule.config.get("channel")

    return channel if isinstance(channel, str) else None


def is_slack_event_name(name: object) -> TypeGuard[SlackEventName]:
    return isinstance(name, str) and name in SLACK_EVENT_TYPES


def construct_event_trigger(
    name: SlackEventName, connection: CredentialSource
) -> Trigger:
    spec = SLACK_EVENT_TYPES[name]

    async def activate(
        schedule: TriggerSchedule, context: TriggerContext
    ) -> TriggerActivation:
        account = await read_slack_account(context, connection)
        channel = read_schedule_channel(schedule) if spec.channel else None

        return TriggerActivation(
            event_keys=[construct_slack_key(account.id, name, channel)]
        )

    return Trigger(
        description=spec.description,
        config=CHANNEL_CONFIG if spec.channel else {"type": "object", "properties": {}},
        on_schedule_active=activate,
    )


def construct_event_triggers(connection: CredentialSource) -> dict[str, Trigger]:
    """One trigger per Slack event type, each running a schedule on that type, in one channel or all."""
    return {
        name: construct_event_trigger(name, connection) for name in SLACK_EVENT_TYPES
    }


def summarize_event(data: SlackEventData) -> str:
    parts = [
        f"Slack {data.type}",
        data.user and f" by {data.user}",
        data.channel and f" in {data.channel}",
    ]

    return truncate_summary("".join(part for part in parts if part))


def read_typed_event(
    request: JsonObject, event: SlackEvent, account: str, event_id: str
) -> list[SourceEvent]:
    """Reads a callback's event under the keys its type's trigger subscribes schedules to."""
    name = event.get("subtype") if event.get("type") == "message" else event.get("type")
    if not is_slack_event_name(name):
        return []

    spec = SLACK_EVENT_TYPES[name]
    actor = spec.actor(event) if spec.actor else event
    if is_own_message(request, actor):
        return []

    data = SlackEventData(
        type=name,
        event_id=event_id,
        account=account,
        channel=spec.channel(event) if spec.channel else None,
        user=read_id(actor.get("user")),
        event=event,
    )

    keys = [construct_slack_key(account, name)]
    if data.channel is not None:
        keys.append(construct_slack_key(account, name, data.channel))

    def construct_fitted(kept: JsonObject, omitted: list[str]) -> JsonObject:
        update = {"event": kept, **({"omitted": omitted} if omitted else {})}

        return data.model_copy(update=update).model_dump(
            mode="json", exclude_unset=True
        )

    fitted = TriggerEvent(
        id=event_id,
        summary=summarize_event(data),
        data=fit_largest_fields(event, construct_fitted),
    )

    return [
        ReportedEvent(
            event_keys=[key for key in keys if len(key) <= MAX_EVENT_KEY_LENGTH],
            event=fitted,
        )
    ]
