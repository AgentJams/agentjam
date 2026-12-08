import json
from collections.abc import Callable
from dataclasses import dataclass
from typing import Literal, TypeGuard
from urllib.parse import parse_qsl

from agentjam._connections import CredentialSource
from agentjam._errors import AgentJamError
from agentjam._events import (
    MAX_EVENT_KEY_LENGTH,
    MAX_EVENT_KEYS,
    ReportedEvent,
    SourceEvent,
    fit_largest_fields,
)
from agentjam._models import WireModel
from agentjam._polling import truncate_summary
from agentjam._slack_events import (
    CHANNEL_PROPERTY,
    FieldReader,
    construct_slack_key,
    read_field,
    read_id,
    read_object,
    read_schedule_channel,
    read_slack_account,
)
from agentjam._types import (
    JsonObject,
    Trigger,
    TriggerActivation,
    TriggerContext,
    TriggerEvent,
    TriggerSchedule,
)

SlackInteractionType = Literal[
    "command", "block_actions", "view_submission", "shortcut", "message_action"
]
"""A Slack interaction `slack_triggers` has a trigger for, such as a slash `command`."""


@dataclass(frozen=True, kw_only=True)
class WatchedProperty:
    name: str
    description: str


@dataclass(frozen=True, kw_only=True)
class SlackInteractionSpec:
    description: str
    property: WatchedProperty
    """The config property naming what a schedule watches, such as one slash command."""
    read_names: Callable[[JsonObject], list[str | None]]
    read_account: FieldReader
    read_user: FieldReader
    read_channel: FieldReader | None = None


class SlackInteractionData(WireModel):
    """A Slack interaction, as the `task.event.data` of a run of one of the interaction triggers `slack_triggers()` returns."""

    type: SlackInteractionType
    name: str
    """The slash command, action id or callback id the interaction is filed under, such as `/deploy`."""
    account: str
    """The workspace that installed the app, or its organization for an organization-wide install."""
    channel: str | None
    user: str | None
    """The user who interacted."""
    trigger_id: str
    """Opens a modal in reply with `views.open`, within 3 seconds of the interaction."""
    response_url: str | None
    """Posts replies where the interaction happened for 30 minutes, when Slack gives one."""
    payload: JsonObject
    """The interaction as Slack sent it, with a slash command's form fields as an object."""
    omitted: list[str] | None = None
    """The fields of `payload` left out, largest first, to fit an event's size limit."""


CALLBACK_PROPERTY = WatchedProperty(
    name="callbackId", description="The callback id the app gave it, such as feedback."
)


def read_payload_account(payload: JsonObject) -> str | None:
    is_enterprise = payload.get("is_enterprise_install") is True

    return read_id(payload.get("enterprise" if is_enterprise else "team"))


def read_form_account(form: JsonObject) -> str | None:
    is_enterprise = form.get("is_enterprise_install") == "true"

    return read_field("enterprise_id" if is_enterprise else "team_id")(form)


def read_action_ids(payload: JsonObject) -> list[str | None]:
    actions = payload.get("actions")

    return [
        read_field("action_id")(read_object(action))
        for action in (actions if isinstance(actions, list) else [])
    ]


def read_action_channel(payload: JsonObject) -> str | None:
    channel = read_field("channel", "id")(payload)

    return (
        channel
        if channel is not None
        else read_field("container", "channel_id")(payload)
    )


def read_callback_id(payload: JsonObject) -> list[str | None]:
    return [read_field("callback_id")(payload)]


SLACK_INTERACTIONS: dict[SlackInteractionType, SlackInteractionSpec] = {
    "command": SlackInteractionSpec(
        description="Someone runs one of the app's slash commands, in any channel or in one when `channel` is set",
        property=WatchedProperty(
            name="command", description="The slash command to watch, such as /deploy."
        ),
        read_names=lambda form: [read_field("command")(form)],
        read_channel=read_field("channel_id"),
        read_account=read_form_account,
        read_user=read_field("user_id"),
    ),
    "block_actions": SlackInteractionSpec(
        description="Someone clicks a button or picks an option in one of the app's messages or views",
        property=WatchedProperty(
            name="actionId",
            description="The action id of the element to watch, such as approve.",
        ),
        read_names=read_action_ids,
        read_channel=read_action_channel,
        read_account=read_payload_account,
        read_user=read_field("user"),
    ),
    "view_submission": SlackInteractionSpec(
        description="Someone submits one of the app's modals",
        property=CALLBACK_PROPERTY,
        read_names=lambda payload: [read_field("view", "callback_id")(payload)],
        read_account=read_payload_account,
        read_user=read_field("user"),
    ),
    "shortcut": SlackInteractionSpec(
        description="Someone runs one of the app's global shortcuts",
        property=CALLBACK_PROPERTY,
        read_names=read_callback_id,
        read_account=read_payload_account,
        read_user=read_field("user"),
    ),
    "message_action": SlackInteractionSpec(
        description="Someone runs one of the app's message shortcuts on a message",
        property=CALLBACK_PROPERTY,
        read_names=read_callback_id,
        read_channel=read_field("channel", "id"),
        read_account=read_payload_account,
        read_user=read_field("user"),
    ),
}


def is_interaction_type(type: object) -> TypeGuard[SlackInteractionType]:
    return isinstance(type, str) and type in SLACK_INTERACTIONS


def read_watched_name(schedule: TriggerSchedule, property: str) -> str:
    name = schedule.config.get(property)
    if not isinstance(name, str):
        raise AgentJamError(
            f"The {schedule.trigger} trigger needs `{property}` to know what to watch"
        )

    return name


def construct_interaction_trigger(
    type: SlackInteractionType, connection: CredentialSource
) -> Trigger:
    spec = SLACK_INTERACTIONS[type]
    property = spec.property.name

    async def activate(
        schedule: TriggerSchedule, context: TriggerContext
    ) -> TriggerActivation:
        account = await read_slack_account(context, connection)
        name = read_watched_name(schedule, property)
        channel = read_schedule_channel(schedule) if spec.read_channel else None
        scope = name if channel is None else f"{name}:{channel}"

        return TriggerActivation(
            event_keys=[construct_slack_key(account.id, type, scope)]
        )

    properties: JsonObject = {
        property: {"type": "string", "description": spec.property.description}
    }
    if spec.read_channel:
        properties["channel"] = CHANNEL_PROPERTY

    return Trigger(
        description=spec.description,
        config={"type": "object", "properties": properties, "required": [property]},
        on_schedule_active=activate,
    )


def construct_interaction_triggers(connection: CredentialSource) -> dict[str, Trigger]:
    """One trigger per Slack interaction, each running a schedule when someone uses what it names."""
    return {
        type: construct_interaction_trigger(type, connection)
        for type in SLACK_INTERACTIONS
    }


def summarize_interaction(data: SlackInteractionData) -> str:
    parts = [
        f"Slack {data.type} {data.name}",
        data.user and f" by {data.user}",
        data.channel and f" in {data.channel}",
    ]

    return truncate_summary("".join(part for part in parts if part))


def read_interaction(
    type: SlackInteractionType, payload: JsonObject
) -> list[SourceEvent]:
    spec = SLACK_INTERACTIONS[type]
    account = spec.read_account(payload)
    trigger_id = read_field("trigger_id")(payload)
    names = [name for name in spec.read_names(payload) if name]
    if account is None or trigger_id is None or not names:
        return []

    channel = spec.read_channel(payload) if spec.read_channel else None
    data = SlackInteractionData(
        type=type,
        name=names[0],
        account=account,
        channel=channel,
        user=spec.read_user(payload),
        trigger_id=trigger_id,
        response_url=read_field("response_url")(payload),
        payload=payload,
    )

    keys = [
        key
        for name in names
        for key in [
            construct_slack_key(account, type, name),
            *(
                []
                if channel is None
                else [construct_slack_key(account, type, f"{name}:{channel}")]
            ),
        ]
        if len(key) <= MAX_EVENT_KEY_LENGTH
    ]

    def construct_fitted(kept: JsonObject, omitted: list[str]) -> JsonObject:
        update = {"payload": kept, **({"omitted": omitted} if omitted else {})}

        return data.model_copy(update=update).model_dump(
            mode="json", exclude_unset=True
        )

    event = TriggerEvent(
        id=trigger_id,
        summary=summarize_interaction(data),
        data=fit_largest_fields(payload, construct_fitted),
    )

    return [ReportedEvent(event_keys=keys[:MAX_EVENT_KEYS], event=event)]


def read_interactions(body: str) -> list[SourceEvent]:
    """Reads the form Slack posts for a slash command or an interaction, such as a button click."""
    form: JsonObject = dict(parse_qsl(body, keep_blank_values=True))
    payload = form.get("payload")
    if payload is None:
        return read_interaction("command", form) if "command" in form else []

    interaction = read_object(json.loads(payload))
    type = interaction.get("type")

    return (
        read_interaction(type, interaction)
        if is_interaction_type(type) and type != "command"
        else []
    )
