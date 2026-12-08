from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Literal, TypeAlias, TypeGuard

from agentjam._connections import CredentialSource
from agentjam._errors import AgentJamError
from agentjam._events import MAX_EVENT_KEY_LENGTH, fit_largest_fields
from agentjam._models import WireModel
from agentjam._polling import truncate_summary
from agentjam._types import (
    Account,
    DispatchedEvent,
    JsonObject,
    JsonSchema,
    Trigger,
    TriggerActivation,
    TriggerContext,
    TriggerSchedule,
)

DIRECT_SCOPE = "@me"
"""Discord's name for the scope of direct messages, which belong to no server."""

DiscordEventName = Literal[
    "message_update",
    "message_delete",
    "message_delete_bulk",
    "message_reaction_add",
    "message_reaction_remove",
    "message_reaction_remove_all",
    "message_reaction_remove_emoji",
    "message_poll_vote_add",
    "message_poll_vote_remove",
    "channel_create",
    "channel_update",
    "channel_delete",
    "channel_pins_update",
    "thread_create",
    "thread_update",
    "thread_delete",
    "guild_update",
    "guild_member_add",
    "guild_member_update",
    "guild_member_remove",
    "guild_ban_add",
    "guild_ban_remove",
    "guild_audit_log_entry_create",
    "guild_role_create",
    "guild_role_update",
    "guild_role_delete",
    "guild_emojis_update",
    "guild_stickers_update",
    "guild_scheduled_event_create",
    "guild_scheduled_event_update",
    "guild_scheduled_event_delete",
    "guild_scheduled_event_user_add",
    "guild_scheduled_event_user_remove",
    "invite_create",
    "invite_delete",
    "voice_state_update",
    "stage_instance_create",
    "stage_instance_update",
    "stage_instance_delete",
    "webhooks_update",
    "integration_create",
    "integration_update",
    "integration_delete",
    "auto_moderation_rule_create",
    "auto_moderation_rule_update",
    "auto_moderation_rule_delete",
    "auto_moderation_action_execution",
]
"""A Gateway event `discord_triggers` has a trigger for, as its lowercased name, such as `message_reaction_add`."""

FieldReader: TypeAlias = Callable[[JsonObject], str | None]


@dataclass(frozen=True)
class DiscordEventSpec:
    description: str
    channel: FieldReader | None = None
    """Reads the channel the event happened in, for event types that happen in one."""
    user: FieldReader | None = None
    """Reads the user who caused the event, or who it's about."""
    guild: FieldReader | None = None
    """Reads the server the event happened in, when it isn't the event's `guild_id`."""


class DiscordEventData(WireModel):
    """A Discord Gateway event, as the `task.event.data` of a run of one of the event type triggers `discord_triggers()` returns."""

    type: DiscordEventName
    guild_id: str
    channel_id: str | None
    """The channel the event happened in, or a thread's parent channel."""
    user_id: str | None
    """The user who caused the event, or who it's about, such as the member who joined."""
    event: JsonObject
    """The event's fields as Discord sent them."""
    omitted: list[str] | None = None
    """The fields of `event` left out, largest first, to fit an event's size limit."""


@dataclass(frozen=True, kw_only=True)
class GatewayDelivery:
    """What the Gateway knows of an event besides its fields."""

    id: str
    """Identifies the event, which the Gateway's session and sequence number make unique."""
    bot_user_id: str


def read_object(value: object) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def read_field(*path: str) -> FieldReader:
    """Reads the text at `path` in a Discord event."""

    def read(event: JsonObject) -> str | None:
        value: object = event
        for key in path:
            value = read_object(value).get(key)

        return value if isinstance(value, str) else None

    return read


read_channel = read_field("channel_id")

read_user = read_field("user_id")

read_member_user = read_field("user", "id")

read_creator = read_field("creator_id")

read_id = read_field("id")

read_parent = read_field("parent_id")

DISCORD_EVENT_TYPES: dict[DiscordEventName, DiscordEventSpec] = {
    "message_update": DiscordEventSpec(
        "A message is edited in a channel the bot can read",
        channel=read_channel,
        user=read_field("author", "id"),
    ),
    "message_delete": DiscordEventSpec(
        "A message is deleted in a channel the bot can read", channel=read_channel
    ),
    "message_delete_bulk": DiscordEventSpec(
        "Messages are deleted in bulk in a channel the bot can read",
        channel=read_channel,
    ),
    "message_reaction_add": DiscordEventSpec(
        "Someone adds a reaction to a message", channel=read_channel, user=read_user
    ),
    "message_reaction_remove": DiscordEventSpec(
        "Someone removes a reaction from a message",
        channel=read_channel,
        user=read_user,
    ),
    "message_reaction_remove_all": DiscordEventSpec(
        "Every reaction is removed from a message", channel=read_channel
    ),
    "message_reaction_remove_emoji": DiscordEventSpec(
        "Every reaction of one emoji is removed from a message", channel=read_channel
    ),
    "message_poll_vote_add": DiscordEventSpec(
        "Someone votes in a poll", channel=read_channel, user=read_user
    ),
    "message_poll_vote_remove": DiscordEventSpec(
        "Someone takes back a vote in a poll", channel=read_channel, user=read_user
    ),
    "channel_create": DiscordEventSpec("A channel is created", channel=read_id),
    "channel_update": DiscordEventSpec("A channel is updated", channel=read_id),
    "channel_delete": DiscordEventSpec("A channel is deleted", channel=read_id),
    "channel_pins_update": DiscordEventSpec(
        "A message is pinned or unpinned", channel=read_channel
    ),
    "thread_create": DiscordEventSpec(
        "A thread is created, or the bot is added to one",
        channel=read_parent,
        user=read_field("owner_id"),
    ),
    "thread_update": DiscordEventSpec("A thread is updated", channel=read_parent),
    "thread_delete": DiscordEventSpec("A thread is deleted", channel=read_parent),
    "guild_update": DiscordEventSpec("The server is updated", guild=read_id),
    "guild_member_add": DiscordEventSpec(
        "Someone joins the server. Needs the privileged `guildMembers` intent",
        user=read_member_user,
    ),
    "guild_member_update": DiscordEventSpec(
        "A member of the server is updated, such as their roles. Needs the privileged `guildMembers` intent",
        user=read_member_user,
    ),
    "guild_member_remove": DiscordEventSpec(
        "Someone leaves or is removed from the server. Needs the privileged `guildMembers` intent",
        user=read_member_user,
    ),
    "guild_ban_add": DiscordEventSpec(
        "Someone is banned from the server", user=read_member_user
    ),
    "guild_ban_remove": DiscordEventSpec(
        "Someone is unbanned from the server", user=read_member_user
    ),
    "guild_audit_log_entry_create": DiscordEventSpec(
        "An entry is added to the server's audit log. Needs the bot to have the View Audit Log permission",
        user=read_user,
    ),
    "guild_role_create": DiscordEventSpec("A role is created"),
    "guild_role_update": DiscordEventSpec("A role is updated"),
    "guild_role_delete": DiscordEventSpec("A role is deleted"),
    "guild_emojis_update": DiscordEventSpec("The server's emojis change"),
    "guild_stickers_update": DiscordEventSpec("The server's stickers change"),
    "guild_scheduled_event_create": DiscordEventSpec(
        "A scheduled event is created", channel=read_channel, user=read_creator
    ),
    "guild_scheduled_event_update": DiscordEventSpec(
        "A scheduled event is updated", channel=read_channel, user=read_creator
    ),
    "guild_scheduled_event_delete": DiscordEventSpec(
        "A scheduled event is deleted", channel=read_channel, user=read_creator
    ),
    "guild_scheduled_event_user_add": DiscordEventSpec(
        "Someone signs up for a scheduled event", user=read_user
    ),
    "guild_scheduled_event_user_remove": DiscordEventSpec(
        "Someone backs out of a scheduled event", user=read_user
    ),
    "invite_create": DiscordEventSpec(
        "An invite to the server is created",
        channel=read_channel,
        user=read_field("inviter", "id"),
    ),
    "invite_delete": DiscordEventSpec(
        "An invite to the server is deleted", channel=read_channel
    ),
    "voice_state_update": DiscordEventSpec(
        "Someone joins, leaves, or moves between voice channels",
        channel=read_channel,
        user=read_user,
    ),
    "stage_instance_create": DiscordEventSpec("A stage starts", channel=read_channel),
    "stage_instance_update": DiscordEventSpec(
        "A stage is updated", channel=read_channel
    ),
    "stage_instance_delete": DiscordEventSpec("A stage ends", channel=read_channel),
    "webhooks_update": DiscordEventSpec(
        "A channel's webhooks change", channel=read_channel
    ),
    "integration_create": DiscordEventSpec("An integration is added to the server"),
    "integration_update": DiscordEventSpec("An integration is updated"),
    "integration_delete": DiscordEventSpec("An integration is removed from the server"),
    "auto_moderation_rule_create": DiscordEventSpec(
        "An AutoMod rule is created", user=read_creator
    ),
    "auto_moderation_rule_update": DiscordEventSpec(
        "An AutoMod rule is updated", user=read_creator
    ),
    "auto_moderation_rule_delete": DiscordEventSpec(
        "An AutoMod rule is deleted", user=read_creator
    ),
    "auto_moderation_action_execution": DiscordEventSpec(
        "AutoMod acts on a message, such as by blocking it",
        channel=read_channel,
        user=read_user,
    ),
}

CHANNEL_PROPERTY: JsonSchema = {
    "type": "string",
    "description": "The id of the channel to watch, such as 1234567890. Leave it out to watch every channel the bot can read.",
}


def construct_discord_key(scope: str, kind: str, detail: str | None = None) -> str:
    """Files a Discord event under the server or `DIRECT_SCOPE` it happened in."""
    if detail is None:
        return f"discord:{scope}:{kind}"

    return f"discord:{scope}:{kind}:{detail}"


async def read_discord_account(
    context: TriggerContext, connection: CredentialSource
) -> Account:
    connected = await context.account(connection)
    if connected is None:
        raise AgentJamError(
            "The schedule has no Discord server connected, so it can't watch Discord"
        )

    return connected


def read_config_text(schedule: TriggerSchedule, key: str) -> str | None:
    value = schedule.config.get(key)

    return value if isinstance(value, str) else None


def is_discord_event_name(name: str) -> TypeGuard[DiscordEventName]:
    return name in DISCORD_EVENT_TYPES


def construct_event_trigger(
    name: DiscordEventName, connection: CredentialSource
) -> Trigger:
    spec = DISCORD_EVENT_TYPES[name]

    async def activate(
        schedule: TriggerSchedule, context: TriggerContext
    ) -> TriggerActivation:
        account = await read_discord_account(context, connection)
        channel = read_config_text(schedule, "channel") if spec.channel else None

        return TriggerActivation(
            event_keys=[construct_discord_key(account.id, name, channel)]
        )

    properties = {"channel": CHANNEL_PROPERTY} if spec.channel else {}

    return Trigger(
        description=spec.description,
        config={"type": "object", "properties": properties},
        on_schedule_active=activate,
    )


def construct_event_triggers(connection: CredentialSource) -> dict[str, Trigger]:
    """One trigger per Discord Gateway event type, each running a schedule on that type in its server."""
    return {
        name: construct_event_trigger(name, connection) for name in DISCORD_EVENT_TYPES
    }


def summarize_event(data: DiscordEventData) -> str:
    parts = [
        f"Discord {data.type}",
        data.user_id and f" by {data.user_id}",
        data.channel_id and f" in {data.channel_id}",
    ]

    return truncate_summary("".join(part for part in parts if part))


def read_gateway_event(
    kind: str, fields: object, delivery: GatewayDelivery
) -> list[DispatchedEvent]:
    """Reads a Gateway dispatch of `kind` under the keys its trigger subscribes schedules to."""
    name = kind.lower()
    if not is_discord_event_name(name):
        return []

    spec = DISCORD_EVENT_TYPES[name]
    event = read_object(fields)
    guild = (spec.guild or read_field("guild_id"))(event)
    user = spec.user(event) if spec.user else None
    if guild is None or user == delivery.bot_user_id:
        return []

    data = DiscordEventData(
        type=name,
        guild_id=guild,
        channel_id=spec.channel(event) if spec.channel else None,
        user_id=user,
        event=event,
    )

    keys = [construct_discord_key(guild, name)]
    if data.channel_id is not None:
        keys.append(construct_discord_key(guild, name, data.channel_id))

    def construct_fitted(kept: JsonObject, omitted: list[str]) -> JsonObject:
        update = {"event": kept, **({"omitted": omitted} if omitted else {})}

        return data.model_copy(update=update).model_dump(
            mode="json", exclude_unset=True
        )

    return [
        DispatchedEvent(
            id=delivery.id,
            event_keys=[key for key in keys if len(key) <= MAX_EVENT_KEY_LENGTH],
            summary=summarize_event(data),
            data=fit_largest_fields(event, construct_fitted),
        )
    ]
