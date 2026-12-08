from dataclasses import dataclass
from typing import Literal, TypeAlias

from pydantic import BaseModel, ConfigDict

from agentjam._connections import CredentialSource
from agentjam._discord_events import (
    DIRECT_SCOPE,
    construct_discord_key,
    read_config_text,
    read_discord_account,
)
from agentjam._errors import AgentJamError
from agentjam._models import WireModel
from agentjam._types import (
    DispatchedEvent,
    JsonObject,
    Trigger,
    TriggerActivation,
    TriggerContext,
    TriggerSchedule,
)

InteractionKind: TypeAlias = Literal["command", "component", "modal"]


class DiscordCommandData(WireModel):
    """A slash command someone ran, as the `task.event.data` of a `command` run, whose reply Discord shows as pending."""

    interaction_id: str
    token: str
    """Edits the pending reply through `PATCH /webhooks/{applicationId}/{token}/messages/@original` for 15 minutes."""
    application_id: str
    guild_id: str | None
    """The server's id, or None for a command run in a direct message."""
    channel_id: str | None
    user_id: str
    name: str
    options: list[JsonObject]


class DiscordComponentData(WireModel):
    """A button clicked, a select menu picked or a modal submitted, as the `task.event.data` of a `component` or `modal` run.

    Discord shows a modal's reply as pending, and keeps a component's message as it was.
    """

    interaction_id: str
    token: str
    """Edits the reply, or a component's message, through `PATCH /webhooks/{applicationId}/{token}/messages/@original` for 15 minutes."""
    application_id: str
    guild_id: str | None
    """The server's id, or None for an interaction in a direct message."""
    channel_id: str | None
    user_id: str
    custom_id: str
    """The `custom_id` the app gave the component or modal."""
    message_id: str | None
    """The message holding the component, or None for a modal."""
    data: JsonObject
    """Discord's interaction data, with a select menu's `values` or a modal's `components`."""


class DiscordModel(BaseModel):
    model_config = ConfigDict(frozen=True)


class DiscordUser(DiscordModel):
    id: str
    username: str


class DiscordMember(DiscordModel):
    user: DiscordUser


class DiscordMessageReference(DiscordModel):
    id: str


class DiscordInteraction(DiscordModel):
    """An interaction, as Discord's Gateway sends it."""

    id: str
    token: str
    type: int
    application_id: str
    guild_id: str | None = None
    channel_id: str | None = None
    member: DiscordMember | None = None
    user: DiscordUser | None = None
    message: DiscordMessageReference | None = None
    data: JsonObject | None = None


@dataclass(frozen=True, kw_only=True)
class ReadInteraction:
    """An interaction read into an event, with how to acknowledge it within Discord's three seconds."""

    event: DispatchedEvent
    callback_type: int
    subject: str
    """What was used, such as `/standup`."""


@dataclass(frozen=True, kw_only=True)
class WatchedProperty:
    name: str
    description: str
    what: str


class InteractionType:
    APPLICATION_COMMAND = 2
    MESSAGE_COMPONENT = 3
    MODAL_SUBMIT = 5


DEFERRED_MESSAGE = 5

DEFERRED_UPDATE = 6

WATCHED_PROPERTIES: dict[InteractionKind, WatchedProperty] = {
    "command": WatchedProperty(
        name="name",
        description="The name of the slash command to run on, without its slash, such as standup.",
        what="slash command",
    ),
    "component": WatchedProperty(
        name="customId",
        description="The custom id the app gave the button or select menu, such as approve.",
        what="component",
    ),
    "modal": WatchedProperty(
        name="customId",
        description="The custom id the app gave the modal, such as feedback.",
        what="modal",
    ),
}


def construct_interaction_key(
    kind: InteractionKind, name: str, guild: str | None, user: str
) -> str:
    if guild is None:
        return construct_discord_key(DIRECT_SCOPE, kind, f"{name}:{user}")

    return construct_discord_key(guild, kind, name)


def read_command(
    interaction: DiscordInteraction, user: DiscordUser
) -> ReadInteraction | None:
    fields = interaction.data or {}
    name = fields.get("name")
    if not isinstance(name, str):
        return None

    guild = interaction.guild_id
    data = DiscordCommandData(
        interaction_id=interaction.id,
        token=interaction.token,
        application_id=interaction.application_id,
        guild_id=guild,
        channel_id=interaction.channel_id,
        user_id=user.id,
        name=name,
        options=fields.get("options") or [],
    )
    event = DispatchedEvent(
        id=interaction.id,
        event_keys=[construct_interaction_key("command", name, guild, user.id)],
        summary=f"{user.username} ran /{name}",
        data=data.model_dump(mode="json"),
    )

    return ReadInteraction(
        event=event, callback_type=DEFERRED_MESSAGE, subject=f"/{name}"
    )


def read_component(
    kind: Literal["component", "modal"],
    interaction: DiscordInteraction,
    user: DiscordUser,
) -> ReadInteraction | None:
    fields = interaction.data or {}
    custom_id = fields.get("custom_id")
    if not isinstance(custom_id, str):
        return None

    guild = interaction.guild_id
    data = DiscordComponentData(
        interaction_id=interaction.id,
        token=interaction.token,
        application_id=interaction.application_id,
        guild_id=guild,
        channel_id=interaction.channel_id,
        user_id=user.id,
        custom_id=custom_id,
        message_id=interaction.message.id if interaction.message else None,
        data=fields,
    )
    event = DispatchedEvent(
        id=interaction.id,
        event_keys=[construct_interaction_key(kind, custom_id, guild, user.id)],
        summary=f"{user.username} used the {kind} {custom_id}",
        data=data.model_dump(mode="json"),
    )

    return ReadInteraction(
        event=event,
        callback_type=DEFERRED_UPDATE if kind == "component" else DEFERRED_MESSAGE,
        subject=f"the {kind} {custom_id}",
    )


def read_interaction(interaction: DiscordInteraction) -> ReadInteraction | None:
    """Reads a slash command, component or modal interaction under the keys its trigger subscribes to."""
    user = interaction.member.user if interaction.member else interaction.user
    if user is None:
        return None

    match interaction.type:
        case InteractionType.APPLICATION_COMMAND:
            return read_command(interaction, user)

        case InteractionType.MESSAGE_COMPONENT:
            return read_component("component", interaction, user)

        case InteractionType.MODAL_SUBMIT:
            return read_component("modal", interaction, user)

        case _:
            return None


def construct_interaction_trigger(
    kind: InteractionKind, description: str, connection: CredentialSource
) -> Trigger:
    """A trigger running a schedule on the interaction its config names, in the server or the human's direct messages."""
    watched = WATCHED_PROPERTIES[kind]

    async def activate(
        schedule: TriggerSchedule, context: TriggerContext
    ) -> TriggerActivation:
        account = await read_discord_account(context, connection)
        name = read_config_text(schedule, watched.name)
        if name is None:
            raise AgentJamError(
                f"The schedule names no {watched.what}, so set `{watched.name}` in its config"
            )

        direct = (
            []
            if account.subject is None
            else [
                construct_discord_key(DIRECT_SCOPE, kind, f"{name}:{account.subject}")
            ]
        )

        return TriggerActivation(
            event_keys=[construct_discord_key(account.id, kind, name), *direct]
        )

    properties = {watched.name: {"type": "string", "description": watched.description}}

    return Trigger(
        description=description,
        config={"type": "object", "properties": properties, "required": [watched.name]},
        on_schedule_active=activate,
    )
