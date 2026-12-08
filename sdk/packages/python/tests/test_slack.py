import hashlib
import hmac
import json
import time
from typing import Any

import httpx
import pytest

from agentjam import (
    Agent,
    IncomingTask,
    MemoryRelay,
    OutgoingTask,
    Skill,
    TriggerChoice,
)
from agentjam._errors import AgentJamError
from agentjam._events import (
    ReportedEvent,
    RevokedAccount,
    SourceDelivery,
    SourceRequest,
    SourceResponse,
)
from agentjam._providers import AccountRevocation
from agentjam._types import (
    Account,
    JsonObject,
    TriggerActivation,
    TriggerEvent,
)
from agentjam._utils import resolve_value, spawn
from agentjam.slack import slack_events, slack_triggers
from tests.helpers import drain, flush, launch, wait_until
from tests.sources import AccountSource
from tests.webhooks import (
    FakeContext,
    construct_schedule,
)

SIGNING_SECRET = "signing-secret"

WORKSPACE_ACCOUNT = AccountSource(
    "slack",
    {"bot": ["channels:history", "chat:write"]},
    Account(id="T1", subject="U1"),
    "xoxb-1",
)

CHANNEL_MESSAGE = {
    "type": "message",
    "channel": "C9",
    "channel_type": "channel",
    "user": "U2",
    "text": "Can someone review the launch plan?",
    "ts": "1700000000.000100",
}


def sign_slack(
    payload: JsonObject, age: int = 0, secret: str = SIGNING_SECRET
) -> SourceRequest:
    body = json.dumps(payload)
    timestamp = str(int(time.time()) - age)
    digest = hmac.new(
        secret.encode(), f"v0:{timestamp}:{body}".encode(), hashlib.sha256
    ).hexdigest()
    headers = {
        "x-slack-request-timestamp": timestamp,
        "x-slack-signature": f"v0={digest}",
    }

    return SourceRequest(headers=headers, body=body)


def construct_callback(event: JsonObject, **fields: Any) -> JsonObject:
    return {
        "type": "event_callback",
        "event_id": "Ev1",
        "team_id": "T1",
        "api_app_id": "A1",
        "authorizations": [{"team_id": "T1", "user_id": "UBOT", "is_bot": True}],
        "event": event,
        **fields,
    }


async def read_slack_events(payload: JsonObject) -> list[Any]:
    delivery = await slack_events(signing_secret=SIGNING_SECRET).receive(
        sign_slack(payload)
    )

    return delivery.events


def revoke_slack(reason: str, subject: str | None = None) -> RevokedAccount:
    revocation = AccountRevocation(id="T1", subject=subject, reason=reason)

    return RevokedAccount(provider="slack", revocation=revocation)


async def test_answers_slacks_url_check_with_its_challenge() -> None:
    delivery = await slack_events(signing_secret=SIGNING_SECRET).receive(
        sign_slack({"type": "url_verification", "challenge": "abc123"})
    )

    assert delivery == SourceDelivery(
        response=SourceResponse(
            status=200, headers={"content-type": "text/plain"}, body="abc123"
        )
    )


@pytest.mark.parametrize(
    "request_",
    [
        sign_slack(construct_callback(CHANNEL_MESSAGE), 0, "other-secret"),
        sign_slack(construct_callback(CHANNEL_MESSAGE), 301),
        SourceRequest(headers={}, body=json.dumps(construct_callback(CHANNEL_MESSAGE))),
    ],
    ids=["a wrong signature", "a replayed request over 5 minutes old", "no signature"],
)
async def test_refuses_an_unverified_slack_request(request_: SourceRequest) -> None:
    delivery = await slack_events(signing_secret=SIGNING_SECRET).receive(request_)

    assert delivery == SourceDelivery(
        response=SourceResponse(status=401, body="Invalid Slack signature")
    )


async def test_verifies_a_slack_httpx_request() -> None:
    signed = sign_slack(construct_callback(CHANNEL_MESSAGE))
    request = httpx.Request(
        "POST", "https://a.example/slack", headers=signed.headers, content=signed.body
    )

    delivery = await slack_events(signing_secret=SIGNING_SECRET).receive(request)

    assert delivery.response == SourceResponse(status=200)
    assert len(delivery.events) == 1


async def test_reads_a_channel_message_under_its_channels_key_and_every_channels() -> (
    None
):
    delivery = await slack_events(signing_secret=SIGNING_SECRET).receive(
        sign_slack(construct_callback(CHANNEL_MESSAGE))
    )

    assert delivery.response == SourceResponse(status=200)
    assert delivery.events == [
        ReportedEvent(
            event_keys=["slack:T1:message:C9", "slack:T1:message"],
            event=TriggerEvent(
                id="Ev1",
                summary="New Slack message from U2 in C9",
                data={
                    "channel": "C9",
                    "ts": "1700000000.000100",
                    "user": "U2",
                    "text": "Can someone review the launch plan?",
                    "team": "T1",
                },
            ),
        )
    ]


async def test_keeps_a_replys_thread() -> None:
    reply = {**CHANNEL_MESSAGE, "thread_ts": "1699999999.000001"}

    [reported] = await read_slack_events(construct_callback(reply))

    assert reported.event.data["thread_ts"] == "1699999999.000001"


async def test_reads_a_mention_under_the_mention_keys() -> None:
    mention = {**CHANNEL_MESSAGE, "type": "app_mention", "text": "<@UBOT> hi"}

    [reported] = await read_slack_events(construct_callback(mention))

    assert reported.event_keys == ["slack:T1:mention:C9", "slack:T1:mention"]
    assert reported.event.summary == "U2 mentioned the app in C9"


async def test_reads_a_direct_message_under_its_senders_key() -> None:
    direct = {**CHANNEL_MESSAGE, "channel": "D1", "channel_type": "im"}

    [reported] = await read_slack_events(construct_callback(direct))

    assert reported.event_keys == ["slack:T1:directMessage:U2"]
    assert reported.event.summary == "Direct message from U2"


async def test_files_an_organization_wide_installs_events_under_the_organization() -> (
    None
):
    payload = construct_callback(
        CHANNEL_MESSAGE,
        enterprise_id="E1",
        authorizations=[
            {"user_id": "UBOT", "is_bot": True, "is_enterprise_install": True}
        ],
    )

    [reported] = await read_slack_events(payload)

    assert reported.event_keys == ["slack:E1:message:C9", "slack:E1:message"]


@pytest.mark.parametrize(
    "fields",
    [
        {"user": "UBOT"},
        {"user": None, "bot_id": "B1", "app_id": "A1"},
    ],
    ids=["the app's bot user", "the app's bot"],
)
async def test_leaves_out_a_message_from_the_app(fields: JsonObject) -> None:
    events = await read_slack_events(construct_callback({**CHANNEL_MESSAGE, **fields}))

    assert events == []


@pytest.mark.parametrize("subtype", ["message_changed", "message_deleted"])
async def test_files_an_edit_or_deletion_only_under_its_own_types_keys(
    subtype: str,
) -> None:
    message = {**CHANNEL_MESSAGE, "subtype": subtype}

    [reported] = await read_slack_events(construct_callback(message))

    assert reported.event_keys == [f"slack:T1:{subtype}", f"slack:T1:{subtype}:C9"]


async def test_keeps_a_message_from_another_apps_bot() -> None:
    other = {**CHANNEL_MESSAGE, "bot_id": "B2", "app_id": "A2", "user": "U3"}

    assert len(await read_slack_events(construct_callback(other))) == 1


async def test_reports_an_uninstall_as_the_workspaces_revoked_account() -> None:
    events = await read_slack_events(construct_callback({"type": "app_uninstalled"}))

    assert events == [revoke_slack("The workspace uninstalled the Slack app")]


async def test_reports_revoked_user_tokens_per_human_and_a_revoked_bot_token_for_the_workspace() -> (
    None
):
    users = {"type": "tokens_revoked", "tokens": {"oauth": ["U1", "U2"]}}
    bot = {"type": "tokens_revoked", "tokens": {"oauth": ["U1"], "bot": ["UBOT"]}}

    assert await read_slack_events(construct_callback(users)) == [
        revoke_slack("The human revoked the Slack app's access", "U1"),
        revoke_slack("The human revoked the Slack app's access", "U2"),
    ]
    assert await read_slack_events(construct_callback(bot)) == [
        revoke_slack("Slack revoked the app's bot token")
    ]


async def test_files_other_event_types_under_the_keys_map_assigns_dropping_them_without() -> (
    None
):
    star = {"type": "star_added", "user": "U2", "item": {"type": "file"}}
    source = slack_events(
        signing_secret=SIGNING_SECRET,
        map=lambda event, account: [f"slack:{account}:star:{event['user']}"],
    )

    delivery = await source.receive(sign_slack(construct_callback(star)))

    assert delivery.events == [
        ReportedEvent(
            event_keys=["slack:T1:star:U2"],
            event=TriggerEvent(id="Ev1", summary="Slack star_added event", data=star),
        )
    ]
    assert await read_slack_events(construct_callback(star)) == []


async def test_files_an_event_type_with_a_trigger_under_its_own_keys_and_the_ones_map_assigns() -> (
    None
):
    reaction = {"type": "reaction_added", "user": "U2", "reaction": "eyes"}
    source = slack_events(
        signing_secret=SIGNING_SECRET,
        map=lambda event, account: [f"slack:{account}:reaction:{event['reaction']}"],
    )

    delivery = await source.receive(sign_slack(construct_callback(reaction)))

    reported = [event for event in delivery.events if isinstance(event, ReportedEvent)]

    assert [event.event_keys for event in reported] == [
        ["slack:T1:reaction:eyes"],
        ["slack:T1:reaction_added"],
    ]


@pytest.mark.parametrize(
    "payload",
    [
        {"type": "app_rate_limited", "team_id": "T1"},
        construct_callback(CHANNEL_MESSAGE, event_id=None),
    ],
    ids=["another kind of request", "a callback without an event id"],
)
async def test_reads_no_events_from_other_slack_requests(payload: JsonObject) -> None:
    assert await read_slack_events(payload) == []


@pytest.mark.parametrize(
    ("name", "config", "event_keys"),
    [
        ("message", {"channel": "C9"}, ["slack:T1:message:C9"]),
        ("message", {}, ["slack:T1:message"]),
        ("mention", {"channel": "C9"}, ["slack:T1:mention:C9"]),
        ("mention", {}, ["slack:T1:mention"]),
        ("directMessage", {}, ["slack:T1:directMessage:U1"]),
    ],
)
async def test_subscribes_a_slack_schedule_to_its_keys(
    name: str, config: JsonObject, event_keys: list[str]
) -> None:
    context = FakeContext(Account(id="T1", subject="U1"))

    activation = await resolve_value(
        slack_triggers(WORKSPACE_ACCOUNT)[name].on_schedule_active(
            construct_schedule(config), context
        )
    )

    assert activation == TriggerActivation(event_keys=event_keys)


async def test_refuses_a_slack_schedule_without_a_slack_account() -> None:
    with pytest.raises(AgentJamError, match="no Slack account connected"):
        await resolve_value(
            slack_triggers(WORKSPACE_ACCOUNT)["message"].on_schedule_active(
                construct_schedule({}), FakeContext()
            )
        )


async def test_refuses_to_watch_direct_messages_for_an_account_naming_no_human() -> (
    None
):
    with pytest.raises(AgentJamError, match="names no human"):
        await resolve_value(
            slack_triggers(WORKSPACE_ACCOUNT)["directMessage"].on_schedule_active(
                construct_schedule({}), FakeContext(Account(id="T1"))
            )
        )


async def test_runs_each_watching_schedule_on_a_channel_message_with_what_it_needs_to_reply_in_the_thread() -> (
    None
):
    executed: list[IncomingTask] = []
    assistant_skill = Skill(
        name="assistant",
        description="Answers questions in Slack",
        triggers=slack_triggers(WORKSPACE_ACCOUNT),
        connections=[WORKSPACE_ACCOUNT],
    )

    def perform(task: IncomingTask, agent: Agent) -> str:
        executed.append(task)

        return "Replied in the thread"

    relay = MemoryRelay()
    assistant = await launch(
        "assistant", network=relay, skills=[assistant_skill], on_task=perform
    )
    alice = await launch("alice", network=relay)

    schedule = await alice.schedule(
        "assistant",
        "Answer questions in #launch",
        skill="assistant",
        trigger=TriggerChoice(name="message", config={"channel": "C9"}),
    )
    runs: list[OutgoingTask] = []
    spawn(drain(schedule.runs(), runs))
    await flush()
    response = await assistant.receive_events(
        slack_events(signing_secret=SIGNING_SECRET),
        sign_slack(construct_callback(CHANNEL_MESSAGE)),
    )
    await wait_until(lambda: len(runs) == 1)

    assert response == SourceResponse(status=200)
    assert [task.event.data for task in executed if task.event] == [
        {
            "channel": "C9",
            "ts": "1700000000.000100",
            "user": "U2",
            "text": "Can someone review the launch plan?",
            "team": "T1",
        }
    ]
    assert [run.event for run in runs] == [
        TriggerEvent(id="Ev1", summary="New Slack message from U2 in C9")
    ]
