import hashlib
import hmac
import json
import time
from typing import Any
from urllib.parse import urlencode

import pytest

from agentjam._errors import AgentJamError
from agentjam._events import ReportedEvent, SourceRequest, SourceResponse
from agentjam._types import Account, JsonObject, TriggerActivation, TriggerEvent
from agentjam._utils import resolve_value
from agentjam.slack import (
    SlackEventData,
    SlackInteractionData,
    slack_events,
    slack_triggers,
)
from tests.helpers import read_json_config
from tests.sources import AccountSource
from tests.webhooks import FakeContext, construct_schedule

SIGNING_SECRET = "signing-secret"

WORKSPACE_ACCOUNT = AccountSource(
    "slack", {"bot": ["channels:history"]}, Account(id="T1", subject="U1"), "xoxb-1"
)

TRIGGERS = slack_triggers(WORKSPACE_ACCOUNT)

REACTION = {
    "type": "reaction_added",
    "user": "U2",
    "reaction": "eyes",
    "item": {"type": "message", "channel": "C9", "ts": "1700000000.000100"},
}

COMMAND = {
    "command": "/deploy",
    "text": "api production",
    "team_id": "T1",
    "channel_id": "C9",
    "user_id": "U2",
    "trigger_id": "13345224609.738474920.8088930838d88f008e0",
    "response_url": "https://hooks.slack.com/commands/1234/5678",
}


def sign(body: str, content_type: str) -> SourceRequest:
    timestamp = str(int(time.time()))
    digest = hmac.new(
        SIGNING_SECRET.encode(), f"v0:{timestamp}:{body}".encode(), hashlib.sha256
    ).hexdigest()
    headers = {
        "content-type": content_type,
        "x-slack-request-timestamp": timestamp,
        "x-slack-signature": f"v0={digest}",
    }

    return SourceRequest(headers=headers, body=body)


def construct_callback(event: JsonObject) -> SourceRequest:
    payload = {
        "type": "event_callback",
        "event_id": "Ev1",
        "team_id": "T1",
        "api_app_id": "A1",
        "authorizations": [{"team_id": "T1", "user_id": "UBOT", "is_bot": True}],
        "event": event,
    }

    return sign(json.dumps(payload), "application/json")


def construct_form(fields: dict[str, str]) -> SourceRequest:
    return sign(urlencode(fields), "application/x-www-form-urlencoded")


def construct_interaction(payload: JsonObject) -> SourceRequest:
    return construct_form({"payload": json.dumps(payload)})


async def read_events(request: SourceRequest) -> list[Any]:
    delivery = await slack_events(signing_secret=SIGNING_SECRET).receive(request)

    return delivery.events


async def activate(name: str, config: JsonObject) -> TriggerActivation | None:
    return await resolve_value(
        TRIGGERS[name].on_schedule_active(
            construct_schedule(config), FakeContext(Account(id="T1", subject="U1"))
        )
    )


@pytest.mark.parametrize(
    ("name", "config", "event_keys"),
    [
        ("reaction_added", {"channel": "C9"}, ["slack:T1:reaction_added:C9"]),
        ("reaction_added", {}, ["slack:T1:reaction_added"]),
        ("message_changed", {"channel": "C9"}, ["slack:T1:message_changed:C9"]),
        ("team_join", {}, ["slack:T1:team_join"]),
        ("app_home_opened", {}, ["slack:T1:app_home_opened"]),
        ("command", {"command": "/deploy"}, ["slack:T1:command:/deploy"]),
        (
            "command",
            {"command": "/deploy", "channel": "C9"},
            ["slack:T1:command:/deploy:C9"],
        ),
        ("block_actions", {"actionId": "approve"}, ["slack:T1:block_actions:approve"]),
        (
            "view_submission",
            {"callbackId": "feedback"},
            ["slack:T1:view_submission:feedback"],
        ),
        ("shortcut", {"callbackId": "feedback"}, ["slack:T1:shortcut:feedback"]),
        (
            "message_action",
            {"callbackId": "feedback", "channel": "C9"},
            ["slack:T1:message_action:feedback:C9"],
        ),
    ],
)
async def test_subscribes_a_slack_schedule_to_its_triggers_keys(
    name: str, config: JsonObject, event_keys: list[str]
) -> None:
    assert await activate(name, config) == TriggerActivation(event_keys=event_keys)


def test_offers_a_channel_only_for_event_types_that_happen_in_one() -> None:
    assert "channel" in read_json_config(TRIGGERS["reaction_added"])["properties"]
    assert read_json_config(TRIGGERS["team_join"])["properties"] == {}


def test_leaves_revocations_to_the_account_they_revoke() -> None:
    assert "app_uninstalled" not in TRIGGERS
    assert "tokens_revoked" not in TRIGGERS


def test_requires_the_name_an_interaction_is_filed_under() -> None:
    assert read_json_config(TRIGGERS["command"])["required"] == ["command"]
    assert read_json_config(TRIGGERS["block_actions"])["required"] == ["actionId"]
    assert read_json_config(TRIGGERS["shortcut"])["required"] == ["callbackId"]


async def test_refuses_an_interaction_schedule_without_its_name() -> None:
    with pytest.raises(AgentJamError, match="needs `command`"):
        await activate("command", {})


async def test_reads_an_event_under_its_types_key_and_its_channels() -> None:
    data = SlackEventData(
        type="reaction_added",
        event_id="Ev1",
        account="T1",
        channel="C9",
        user="U2",
        event=REACTION,
    )

    assert await read_events(construct_callback(REACTION)) == [
        ReportedEvent(
            event_keys=["slack:T1:reaction_added", "slack:T1:reaction_added:C9"],
            event=TriggerEvent(
                id="Ev1",
                summary="Slack reaction_added by U2 in C9",
                data=data.model_dump(mode="json", exclude_unset=True),
            ),
        )
    ]


async def test_reads_an_edit_as_message_changed_from_the_human_who_edited_it() -> None:
    edit = {
        "type": "message",
        "subtype": "message_changed",
        "channel": "C9",
        "message": {"user": "U2", "text": "Fixed the typo", "ts": "1.2"},
        "previous_message": {"user": "U2", "text": "Fixd the typo", "ts": "1.2"},
    }

    [event] = await read_events(construct_callback(edit))

    assert event.event_keys == [
        "slack:T1:message_changed",
        "slack:T1:message_changed:C9",
    ]
    assert event.event.data["user"] == "U2"


async def test_reads_the_user_an_event_carries_as_an_object_by_its_id() -> None:
    join = {"type": "team_join", "user": {"id": "U3", "name": "carol"}}

    [event] = await read_events(construct_callback(join))

    assert event.event_keys == ["slack:T1:team_join"]
    assert (event.event.data["channel"], event.event.data["user"]) == (None, "U3")


async def test_leaves_out_what_the_app_does_itself() -> None:
    own_edit = {
        "type": "message",
        "subtype": "message_changed",
        "channel": "C9",
        "message": {"bot_id": "B1", "app_id": "A1", "text": "Done", "ts": "1.2"},
    }

    assert await read_events(construct_callback({**REACTION, "user": "UBOT"})) == []
    assert await read_events(construct_callback(own_edit)) == []


async def test_leaves_the_largest_fields_out_of_an_event_too_large_for_its_data() -> (
    None
):
    edit = {
        "type": "message",
        "subtype": "message_changed",
        "channel": "C9",
        "message": {"user": "U2", "text": "x" * 70 * 1024},
        "previous_message": {"user": "U2", "text": "short"},
    }

    [event] = await read_events(construct_callback(edit))

    assert event.event.data["omitted"] == ["message"]
    assert "message" not in event.event.data["event"]
    assert event.event.data["event"]["previous_message"] == {
        "user": "U2",
        "text": "short",
    }


async def test_reads_a_slash_command_under_its_commands_keys() -> None:
    delivery = await slack_events(signing_secret=SIGNING_SECRET).receive(
        construct_form(COMMAND)
    )
    data = SlackInteractionData(
        type="command",
        name="/deploy",
        account="T1",
        channel="C9",
        user="U2",
        trigger_id=COMMAND["trigger_id"],
        response_url=COMMAND["response_url"],
        payload=COMMAND,
    )

    assert delivery.response == SourceResponse(status=200)
    assert delivery.events == [
        ReportedEvent(
            event_keys=["slack:T1:command:/deploy", "slack:T1:command:/deploy:C9"],
            event=TriggerEvent(
                id=COMMAND["trigger_id"],
                summary="Slack command /deploy by U2 in C9",
                data=data.model_dump(mode="json", exclude_unset=True),
            ),
        )
    ]


async def test_reads_a_button_click_under_each_of_its_actions_keys() -> None:
    click = {
        "type": "block_actions",
        "team": {"id": "T1"},
        "user": {"id": "U2"},
        "channel": {"id": "C9"},
        "trigger_id": "t1",
        "response_url": "https://hooks.slack.com/actions/1",
        "actions": [{"action_id": "approve", "value": "deploy-42"}],
    }

    [event] = await read_events(construct_interaction(click))

    assert event.event_keys == [
        "slack:T1:block_actions:approve",
        "slack:T1:block_actions:approve:C9",
    ]
    assert event.event.id == "t1"
    assert event.event.data["name"] == "approve"


async def test_skips_actions_with_an_empty_action_id() -> None:
    click = {
        "type": "block_actions",
        "team": {"id": "T1"},
        "trigger_id": "t1",
        "actions": [{"action_id": ""}, {"action_id": "approve"}],
    }

    [event] = await read_events(construct_interaction(click))

    assert event.event_keys == ["slack:T1:block_actions:approve"]
    assert event.event.data["name"] == "approve"


@pytest.mark.parametrize(
    ("type", "fields"),
    [
        ("view_submission", {"view": {"callback_id": "feedback"}}),
        ("shortcut", {"callback_id": "feedback"}),
        ("message_action", {"callback_id": "feedback"}),
    ],
)
async def test_reads_an_interaction_under_its_callback_ids_key(
    type: str, fields: JsonObject
) -> None:
    payload = {
        "type": type,
        "team": {"id": "T1"},
        "user": {"id": "U2"},
        "trigger_id": "t1",
        **fields,
    }

    [event] = await read_events(construct_interaction(payload))

    assert event.event_keys == [f"slack:T1:{type}:feedback"]
    assert event.event.data["name"] == "feedback"
    assert event.event.data["responseUrl"] is None


async def test_files_an_organization_wide_installs_interactions_under_the_organization() -> (
    None
):
    shortcut = {
        "type": "shortcut",
        "team": {"id": "T1"},
        "enterprise": {"id": "E1"},
        "is_enterprise_install": True,
        "user": {"id": "U2"},
        "trigger_id": "t1",
        "callback_id": "feedback",
    }

    [event] = await read_events(construct_interaction(shortcut))

    assert event.event_keys == ["slack:E1:shortcut:feedback"]


@pytest.mark.parametrize(
    "payload",
    [
        {"type": "shortcut", "team": {"id": "T1"}, "callback_id": "feedback"},
        {"type": "shortcut", "trigger_id": "t1", "callback_id": "feedback"},
        {"type": "block_actions", "team": {"id": "T1"}, "trigger_id": "t1"},
        {"type": "block_suggestion", "team": {"id": "T1"}, "trigger_id": "t1"},
    ],
    ids=["no trigger id", "no team", "no actions", "an unwatched type"],
)
async def test_reads_nothing_from_an_interaction_it_cant_file(
    payload: JsonObject,
) -> None:
    assert await read_events(construct_interaction(payload)) == []


async def test_reads_nothing_from_slacks_certificate_check() -> None:
    delivery = await slack_events(signing_secret=SIGNING_SECRET).receive(
        construct_form({"ssl_check": "1", "token": "legacy"})
    )

    assert delivery.response == SourceResponse(status=200)
    assert delivery.events == []


async def test_refuses_an_interaction_without_slacks_signature() -> None:
    request = construct_interaction({"type": "shortcut"})
    forged = SourceRequest(
        headers={**request.headers, "x-slack-signature": "v0=forged"},
        body=request.body,
    )

    delivery = await slack_events(signing_secret=SIGNING_SECRET).receive(forged)

    assert delivery.response.status == 401
