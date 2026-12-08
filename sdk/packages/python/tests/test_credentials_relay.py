from dataclasses import dataclass
from typing import Any

import pytest

from agentjam import (
    ConnectionCard,
    MemoryRelay,
    ProposalAction,
    SkillCard,
    TriggerCard,
    TriggerChoice,
)
from agentjam._protocol import (
    AcceptEnvelope,
    ConnectionReadyEnvelope,
    ConnectionRequiredEnvelope,
    ConnectionRevokedEnvelope,
    ParentRef,
    ProposeEnvelope,
    RequireEnvelope,
)
from agentjam._types import ActionOrigin
from tests.credentials import DAILY, GMAIL
from tests.helpers import Member, card, flush, join, start_first_runs_right_away

SKILLS = [
    SkillCard(
        name="inbox",
        description="Summarizes your inbox",
        connections=[ConnectionCard(provider="google", scopes={"default": [GMAIL]})],
        triggers=[TriggerCard(name="new_email", description="Mail", config={})],
    )
]

ACTION = ProposalAction(kind="oauth", provider="google", url="https://auth.example")

ORIGIN = ActionOrigin(requester="inbox", task_id="p", executor="mail")

SCHEDULE_PARENT = ParentRef(kind="schedule", requester="alice", id="s")

REASON = "Give the app access to acme/api"


@pytest.fixture(autouse=True)
def start_runs() -> None:
    start_first_runs_right_away()


def list_wires(member: Member) -> list[dict[str, Any]]:
    return [envelope.to_wire() for envelope in member.inbox]


def list_types(member: Member) -> list[str]:
    return [envelope.type for envelope in member.inbox]


def has_wire(member: Member, expected: dict[str, Any]) -> bool:
    """Returns whether `member` received an envelope whose wire form holds every field of `expected`."""
    return any(expected.items() <= wire.items() for wire in list_wires(member))


@dataclass
class RelaySetup:
    relay: MemoryRelay
    executor: Member
    requester: Member

    async def propose(self, id: str, **fields: Any) -> None:
        await self.requester.connection.send(
            ProposeEnvelope(
                id=id, to="inbox", text="Summarize", skill="inbox", **fields
            )
        )

    async def accept(self, reply_to: str) -> None:
        await self.executor.connection.send(
            AcceptEnvelope(id=f"{reply_to}:accept", to="alice", reply_to=reply_to)
        )

    async def require(self, reply_to: str, actions: list[ProposalAction]) -> None:
        await self.executor.connection.send(
            RequireEnvelope(
                id=f"{reply_to}:require", to="alice", reply_to=reply_to, actions=actions
            )
        )

    async def ready(self, proposal_id: str) -> None:
        await self.executor.connection.send(
            ConnectionReadyEnvelope(
                id=f"{proposal_id}:ready",
                to="alice",
                proposal_id=proposal_id,
                provider="google",
            )
        )

    async def revoke(self, reason: str | None = None) -> None:
        await self.executor.connection.send(
            ConnectionRevokedEnvelope(
                id="revoked-1",
                to="alice",
                provider="google",
                principal="guest:alice",
                reason=reason,
            )
        )


async def setup_relay() -> RelaySetup:
    relay = MemoryRelay()
    executor = await join(relay, card("inbox", SKILLS))
    requester = await join(relay, card("alice"))

    return RelaySetup(relay, executor, requester)


@dataclass
class PreparationSetup(RelaySetup):
    delegate: Member

    async def prepare(self, id: str, **fields: Any) -> None:
        options = {"skill": "inbox", "parent": SCHEDULE_PARENT} | fields
        await self.executor.connection.send(
            ProposeEnvelope(id=id, to="mail", text="Prepare", prepare=True, **options)
        )

    async def ready_delegate(self) -> None:
        await self.delegate.connection.send(
            ConnectionReadyEnvelope(
                id="p:ready", to="inbox", proposal_id="p", provider="google"
            )
        )


async def setup_preparation() -> PreparationSetup:
    """Proposes schedule "s" to "inbox", which prepares "p" with "mail", whose human must connect Google."""
    relayed = await setup_relay()
    delegate = await join(relayed.relay, card("mail", SKILLS))
    prepared = PreparationSetup(
        relayed.relay, relayed.executor, relayed.requester, delegate
    )

    await prepared.propose("s", cron=DAILY)
    await prepared.prepare("p")
    await delegate.connection.send(
        RequireEnvelope(id="p:require", to="inbox", reply_to="p", actions=[ACTION])
    )

    return prepared


def copy_action(action: ProposalAction) -> ProposalAction:
    return action.model_copy(update={"origin": ORIGIN})


async def test_starts_a_schedule_once_its_delegates_action_is_taken_telling_its_requester_for_whom() -> (
    None
):
    prepared = await setup_preparation()
    await prepared.require("s", [copy_action(ACTION)])

    await prepared.ready_delegate()
    await flush()

    assert {
        "type": "task.propose",
        "prepare": True,
        "principal": "guest:alice",
    }.items() <= (list_wires(prepared.delegate)[0].items())
    assert has_wire(
        prepared.requester,
        {
            "type": "connection.ready",
            "from": "inbox",
            "proposalId": "s",
            "provider": "google",
            "origin": {"requester": "inbox", "taskId": "p", "executor": "mail"},
        },
    )
    assert has_wire(prepared.requester, {"type": "task.recur", "scheduleId": "s"})


async def test_starts_a_schedule_only_once_both_its_own_action_and_its_delegates_are_taken() -> (
    None
):
    prepared = await setup_preparation()
    await prepared.require("s", [ACTION, copy_action(ACTION)])

    await prepared.ready_delegate()
    await flush()

    assert "task.recur" not in list_types(prepared.requester)

    await prepared.ready("s")
    await flush()

    assert list_types(prepared.requester).count("task.recur") == 1


async def test_delivers_a_task_require() -> None:
    relayed = await setup_relay()

    await relayed.propose("task-1")
    await relayed.require("task-1", [ACTION])
    await flush()

    assert list_wires(relayed.requester) == [
        {
            "type": "task.require",
            "id": "task-1:require",
            "from": "inbox",
            "to": "alice",
            "replyTo": "task-1",
            "actions": [
                {"kind": "oauth", "provider": "google", "url": "https://auth.example"}
            ],
        }
    ]


async def setup_running() -> RelaySetup:
    relayed = await setup_relay()
    await relayed.propose("task-1")
    await relayed.accept("task-1")

    return relayed


async def require_access(
    relayed: RelaySetup, proposal_id: str = "task-1", provider: str = "google"
) -> None:
    await relayed.executor.connection.send(
        ConnectionRequiredEnvelope(
            id=f"{proposal_id}:required",
            to="alice",
            proposal_id=proposal_id,
            provider=provider,
            url=ACTION.url,
            reason=REASON,
        )
    )


async def test_delivers_a_running_tasks_connection_required_then_its_connection_ready() -> (
    None
):
    relayed = await setup_running()

    await require_access(relayed)
    await relayed.ready("task-1")
    await flush()

    assert list_types(relayed.requester) == [
        "task.accept",
        "connection.required",
        "connection.ready",
    ]


async def test_sends_a_trigger_schedules_schedule_start_only_once_its_actions_are_taken() -> (
    None
):
    relayed = await setup_relay()

    await relayed.propose("s", trigger=TriggerChoice(name="new_email", config={}))
    await relayed.require("s", [ACTION])
    await flush()

    assert "schedule.start" not in list_types(relayed.executor)

    await relayed.ready("s")
    await flush()
    starts = [
        wire
        for wire in list_wires(relayed.executor)
        if wire["type"] == "schedule.start"
    ]

    assert len(starts) == 1
    assert {"from": "alice", "scheduleId": "s", "trigger": "new_email"}.items() <= (
        starts[0].items()
    )
