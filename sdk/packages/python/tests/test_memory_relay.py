import asyncio
import contextlib
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Any
from unittest.mock import ANY

import httpx
import pytest

from agentjam import _cron
from agentjam._errors import (
    AgentJamError,
    AgentNotFoundError,
)
from agentjam._files import File
from agentjam._protocol import (
    AcceptEnvelope,
    ActionsEnvelope,
    ArtifactEnvelope,
    AttachmentRef,
    CancelEnvelope,
    CompleteEnvelope,
    ConnectionReadyEnvelope,
    DeliveredEnvelope,
    DispatchDraft,
    ErrorEnvelope,
    MessageEnvelope,
    ParentRef,
    ProposeEnvelope,
    RecurEnvelope,
    RejectEnvelope,
    ReplyEnvelope,
    RequireEnvelope,
    ScheduleEndEnvelope,
    TriggerFireDraft,
    TriggerSubscribeDraft,
)
from agentjam._relay.base import SecretGrant, SessionOptions
from agentjam._relay.memory import MemoryConnection, MemoryRelay
from agentjam._relay.secrets import SecretStub
from agentjam._types import (
    AgentCard,
    AgentQuery,
    AllowedRequest,
    AttachmentMatch,
    AttachmentRequirement,
    AttachmentRequirements,
    ConnectionCard,
    Cron,
    FollowUpCondition,
    ProfileUpdate,
    ProposalAction,
    ScheduleFollowUp,
    SkillCard,
    TriggerCard,
    TriggerChoice,
)

DAILY = Cron(expression="0 9 * * *")

TRIAGE = SkillCard(
    name="triage",
    description="Triages email",
    triggers=[TriggerCard(name="email", description="A new email", config={})],
)

EMAIL = TriggerChoice(name="email", config={})


@dataclass
class Joined:
    connection: MemoryConnection
    inbox: list[DeliveredEnvelope] = field(default_factory=list)

    def list_ids(self) -> list[str]:
        return [envelope.id for envelope in self.inbox]

    def list_types(self) -> list[str]:
        return [envelope.type for envelope in self.inbox]

    def list_wire(self) -> list[dict[str, Any]]:
        return [envelope.to_wire() for envelope in self.inbox]


def card(name: str, skills: list[SkillCard] | None = None) -> AgentCard:
    return AgentCard(name=name, description=f"The {name} agent", skills=skills or [])


async def join(relay: MemoryRelay, agent: AgentCard) -> Joined:
    """Joins the relay directly, creating the agent unless it exists, and records every envelope the session receives."""
    profile = ProfileUpdate(description=agent.description, skills=agent.skills)
    with contextlib.suppress(AgentJamError):
        await relay.create(agent.name, profile)

    inbox: list[DeliveredEnvelope] = []

    async def receive(envelope: DeliveredEnvelope) -> None:
        inbox.append(envelope)

    connection = await relay.connect(agent.name, receive)
    assert isinstance(connection, MemoryConnection)

    return Joined(connection, inbox)


async def flush() -> None:
    for _ in range(10):
        await asyncio.sleep(0)


def message_to(to: str, id: str, text: str | None = None) -> MessageEnvelope:
    return MessageEnvelope(
        id=id, to=to, conversation_id="c", text=id if text is None else text
    )


def message_about(to: str, id: str, task_id: str) -> MessageEnvelope:
    return MessageEnvelope(id=id, to=to, conversation_id="c", text=id, task_id=task_id)


def proposal_to(to: str, id: str, **fields: Any) -> ProposeEnvelope:
    return ProposeEnvelope(id=id, to=to, text=id, **fields)


def accept_of(to: str, reply_to: str) -> AcceptEnvelope:
    return AcceptEnvelope(id=f"{reply_to}:accept", to=to, reply_to=reply_to)


def cancel_of(to: str, task_id: str, reason: str | None = None) -> CancelEnvelope:
    return CancelEnvelope(
        id=f"{task_id}:cancel:{reason}", to=to, task_id=task_id, reason=reason
    )


def find_holder(sessions: list[Joined], id: str) -> tuple[Joined, Joined]:
    """Splits two sessions into the one that received envelope `id` and the other."""
    holder = next(session for session in sessions if id in session.list_ids())

    return holder, next(session for session in sessions if session is not holder)


def find_receiver(sessions: list[Joined], type: str) -> tuple[Joined, Joined]:
    receiver = next(session for session in sessions if type in session.list_types())

    return receiver, next(session for session in sessions if session is not receiver)


async def join_sessions() -> tuple[MemoryRelay, Joined, list[Joined]]:
    """Connects "alice" and two sessions of "bob"."""
    relay = MemoryRelay()
    alice = await join(relay, card("alice"))
    sessions = [await join(relay, card("bob")), await join(relay, card("bob"))]

    return relay, alice, sessions


@pytest.fixture
def first_run_now(monkeypatch: pytest.MonkeyPatch) -> None:
    """Makes each schedule's first run due right away, and every later run a short while after the one before."""
    launched: set[str] = set()

    def compute_next_run(cron: Cron, after: datetime) -> datetime:
        if cron.expression in launched:
            return after + timedelta(seconds=0.05)

        launched.add(cron.expression)

        return after

    monkeypatch.setattr(_cron, "compute_next_run", compute_next_run)


async def test_delivers_envelopes_stamped_with_the_senders_name() -> None:
    relay = MemoryRelay()
    alice = await join(relay, card("alice"))
    bob = await join(relay, card("bob"))

    await alice.connection.send(message_to("bob", "1", "hi"))
    await flush()

    assert bob.list_wire() == [
        {
            "type": "message",
            "id": "1",
            "from": "alice",
            "to": "bob",
            "conversationId": "c",
            "text": "hi",
        }
    ]


async def test_round_trips_envelopes_so_recipients_never_share_references() -> None:
    relay = MemoryRelay()
    alice = await join(relay, card("alice"))
    bob = await join(relay, card("bob"))

    await alice.connection.send(message_to("bob", "m1"))
    await bob.connection.send(
        ReplyEnvelope(id="r1", to="alice", reply_to="m1", text="pong")
    )
    await alice.connection.send(message_to("bob", "m2"))
    await flush()
    first = bob.inbox[-1]
    assert isinstance(first, MessageEnvelope)
    first.history.clear()
    await alice.connection.send(message_to("bob", "m3"))
    await flush()

    second = bob.inbox[-1]
    assert isinstance(second, MessageEnvelope)
    assert [turn.id for turn in second.history] == ["m1", "r1"]


async def test_preserves_per_sender_ordering() -> None:
    relay = MemoryRelay()
    alice = await join(relay, card("alice"))
    bob = await join(relay, card("bob"))

    for id in ["1", "2", "3"]:
        await alice.connection.send(message_to("bob", id))

    await flush()

    assert bob.list_ids() == ["1", "2", "3"]


async def test_rejects_envelopes_addressed_to_unknown_agents() -> None:
    relay = MemoryRelay()
    alice = await join(relay, card("alice"))

    with pytest.raises(AgentNotFoundError):
        await alice.connection.send(CompleteEnvelope(id="1", to="ghost", task_id="t"))


async def test_refuses_to_connect_an_agent_it_doesnt_store() -> None:
    relay = MemoryRelay()

    with pytest.raises(AgentJamError, match='No agent named "ghost" exists'):
        await relay.connect("ghost", lambda envelope: asyncio.sleep(0))


async def test_connects_many_sessions_of_one_agent_but_only_one_per_instance() -> None:
    relay = MemoryRelay()
    options = SessionOptions(instance_id="worker-1")

    await join(relay, card("alice"))
    await join(relay, card("alice"))
    await relay.connect("alice", lambda envelope: asyncio.sleep(0), options=options)

    with pytest.raises(
        AgentJamError, match='Instance "worker-1" of "alice" is already connected'
    ):
        await relay.connect("alice", lambda envelope: asyncio.sleep(0), options=options)


async def test_unregisters_the_agent_and_frees_its_name_once_its_connection_closes() -> (
    None
):
    relay = MemoryRelay()
    alice = await join(relay, card("alice"))
    bob = await join(relay, card("bob"))

    await bob.connection.close()

    with pytest.raises(AgentNotFoundError):
        await alice.connection.send(CompleteEnvelope(id="1", to="bob", task_id="t"))

    assert await join(relay, card("bob"))


async def test_stops_a_closed_connection_from_sending_or_evicting_a_newer_session() -> (
    None
):
    relay = MemoryRelay()
    alice = await join(relay, card("alice"))
    stale = await join(relay, card("bob"))

    await stale.connection.close()
    bob = await join(relay, card("bob"))
    await stale.connection.close()

    with pytest.raises(AgentJamError, match="closed"):
        await stale.connection.send(message_to("alice", "1"))

    await alice.connection.send(message_to("bob", "2"))
    await flush()

    assert bob.list_ids() == ["2"]


async def test_attaches_each_conversations_answered_turns_to_its_messages() -> None:
    relay = MemoryRelay()
    alice = await join(relay, card("alice"))
    bob = await join(relay, card("bob"))

    await alice.connection.send(message_to("bob", "m1", "1"))
    await bob.connection.send(
        ReplyEnvelope(id="r1", to="alice", reply_to="m1", text="2")
    )
    await bob.connection.send(message_to("alice", "m2", "3"))
    await alice.connection.send(
        MessageEnvelope(id="m3", to="bob", conversation_id="other", text="4")
    )
    await flush()

    assert alice.list_wire()[-1]["history"] == [
        {"id": "m1", "from": "alice", "to": "bob", "conversationId": "c", "text": "1"},
        {"id": "r1", "from": "bob", "to": "alice", "conversationId": "c", "text": "2"},
    ]
    assert "history" not in bob.list_wire()[-1]


async def test_records_a_turn_once_and_only_after_its_answered() -> None:
    relay = MemoryRelay()
    alice = await join(relay, card("alice"))
    bob = await join(relay, card("bob"))
    reply = ReplyEnvelope(id="r", to="alice", reply_to="m", text="pong")

    await alice.connection.send(message_to("bob", "failed", "x"))
    await bob.connection.send(
        ErrorEnvelope(id="e", to="alice", reply_to="failed", error="boom")
    )
    await alice.connection.send(message_to("bob", "m", "ping"))
    await bob.connection.send(reply)
    await alice.connection.send(message_to("bob", "m", "ping"))
    await bob.connection.send(reply)
    await alice.connection.send(message_to("bob", "next", "again"))
    await flush()

    last = bob.inbox[-1]
    assert isinstance(last, MessageEnvelope)
    assert last.id == "next"
    assert [turn.id for turn in last.history] == ["m", "r"]


async def test_lets_a_messages_recipient_answer_it_again_once_its_answered() -> None:
    relay = MemoryRelay()
    alice = await join(relay, card("alice"))
    bob = await join(relay, card("bob"))
    reply = ReplyEnvelope(id="r", to="alice", reply_to="m", text="pong")

    await alice.connection.send(message_to("bob", "m", "hi"))
    await bob.connection.send(reply)
    await bob.connection.send(reply)
    await flush()

    assert alice.list_ids() == ["r", "r"]


async def test_tells_the_sessions_a_departed_session_worked_with_what_it_abandoned() -> (
    None
):
    relay = MemoryRelay()
    alice = await join(relay, card("alice"))
    carol = await join(relay, card("carol"))
    bob = await join(relay, card("bob"))

    await alice.connection.send(proposal_to("bob", "t"))
    await alice.connection.send(message_to("bob", "m"))
    await bob.connection.close()
    await bob.connection.close()
    await flush()

    assert alice.list_wire() == [
        {
            "type": "disconnect",
            "id": ANY,
            "from": "bob",
            "to": "alice",
            "abandoned": ["t", "m"],
        }
    ]
    assert carol.inbox == []


async def test_finds_agents_by_skill_and_by_free_text_query() -> None:
    relay = MemoryRelay()
    translate = SkillCard(name="translate", description="Translate text into French")
    alice = await join(relay, card("alice"))
    await join(relay, card("translator", [translate]))
    await join(relay, card("calculator", [SkillCard(name="math", description="Sums")]))

    by_skill = await alice.connection.find(AgentQuery(skill="translate"))
    by_query = await alice.connection.find(AgentQuery(query="FRENCH"))
    every = await alice.connection.find(AgentQuery())

    assert by_skill == [card("translator", [translate])]
    assert [agent.name for agent in by_query] == ["translator"]
    assert len(every) == 3


async def test_updates_only_the_profile_fields_set() -> None:
    relay = MemoryRelay()
    alice = await join(relay, card("alice", [TRIAGE]))

    stored = await relay.update("alice", ProfileUpdate(description="Renamed"))

    assert stored.card == AgentCard(
        name="alice", description="Renamed", skills=[TRIAGE]
    )
    assert alice.connection.card == stored.card


async def test_sends_every_follow_up_to_the_session_bound_to_its_task() -> None:
    _, alice, sessions = await join_sessions()

    await alice.connection.send(proposal_to("bob", "t"))
    await flush()
    holder, other = find_holder(sessions, "t")
    for reason in ["a", "b", "c"]:
        await alice.connection.send(cancel_of("bob", "t", reason))

    await flush()

    assert holder.list_types() == [
        "task.propose",
        "task.cancel",
        "task.cancel",
        "task.cancel",
    ]
    assert other.inbox == []


async def test_refuses_a_follow_up_once_the_session_bound_to_its_task_is_gone() -> None:
    _, alice, sessions = await join_sessions()

    await alice.connection.send(proposal_to("bob", "t"))
    await flush()
    holder, _ = find_holder(sessions, "t")
    await holder.connection.close()

    with pytest.raises(AgentNotFoundError):
        await alice.connection.send(cancel_of("bob", "t"))


async def test_keeps_a_conversation_with_the_session_that_answered_it() -> None:
    _, alice, sessions = await join_sessions()

    await alice.connection.send(message_to("bob", "m1"))
    await flush()
    holder, other = find_holder(sessions, "m1")
    await holder.connection.send(
        ReplyEnvelope(id="r1", to="alice", reply_to="m1", text="pong")
    )
    for id in ["m2", "m3", "m4", "m5"]:
        await alice.connection.send(message_to("bob", id))

    await flush()

    assert holder.list_ids() == ["m1", "m2", "m3", "m4", "m5"]
    assert other.inbox == []


async def test_sends_a_message_about_a_task_to_its_other_side_and_only_from_a_party() -> (
    None
):
    relay, alice, sessions = await join_sessions()
    carol = await join(relay, card("carol"))

    await alice.connection.send(proposal_to("bob", "t"))
    await flush()
    holder, other = find_holder(sessions, "t")
    for id in ["m1", "m2", "m3"]:
        await alice.connection.send(message_about("bob", id, "t"))

    await holder.connection.send(message_about("alice", "m4", "t"))
    await flush()

    assert holder.list_ids() == ["t", "m1", "m2", "m3"]
    assert alice.list_ids() == ["m4"]

    with pytest.raises(
        AgentJamError,
        match='This session of "bob" isn\'t a party to task "t" with "alice"',
    ):
        await other.connection.send(message_about("alice", "m5", "t"))

    with pytest.raises(AgentJamError):
        await carol.connection.send(message_about("bob", "m6", "t"))


async def test_sends_a_message_about_an_ended_task_from_any_session_of_a_party_to_a_live_session_on_its_other_side() -> (
    None
):
    _, alice, sessions = await join_sessions()

    await alice.connection.send(proposal_to("bob", "t"))
    await flush()
    holder, other = find_holder(sessions, "t")
    await holder.connection.send(CompleteEnvelope(id="done", to="alice", task_id="t"))
    await holder.connection.close()
    await other.connection.send(message_about("alice", "m1", "t"))
    await alice.connection.send(message_about("bob", "m2", "t"))
    await flush()

    told = alice.inbox[-1]
    [asked] = other.inbox
    assert isinstance(told, MessageEnvelope)
    assert isinstance(asked, MessageEnvelope)
    assert (told.id, told.task_id) == ("m1", "t")
    assert (asked.id, asked.task_id) == ("m2", "t")


async def test_links_uploads_as_data_urls() -> None:
    relay = MemoryRelay()
    alice = await join(relay, card("alice"))
    bob = await join(relay, card("bob"))

    upload_id = await alice.connection.upload(File(b"hello", "notes.txt", "text/plain"))
    attached = [AttachmentRef(attachment_id=upload_id)]
    await alice.connection.send(proposal_to("bob", "t", attachments=attached))
    await bob.connection.send(
        ArtifactEnvelope(
            id="a",
            to="alice",
            task_id="t",
            artifact_id="a",
            kind="file",
            chunk="",
            last=True,
            upload_id=await bob.connection.upload(File(b"\x00")),
        )
    )
    await flush()

    proposal = bob.inbox[0]
    artifact = alice.inbox[0]
    assert isinstance(proposal, ProposeEnvelope)
    assert isinstance(artifact, ArtifactEnvelope)
    assert proposal.attachments == [
        AttachmentRef(
            attachment_id=upload_id,
            name="notes.txt",
            mime_type="text/plain",
            size=5,
            url="data:text/plain;base64,aGVsbG8=",
        )
    ]
    assert artifact.url == "data:application/octet-stream;base64,AA=="


async def test_refuses_an_attachment_its_sender_never_uploaded() -> None:
    relay = MemoryRelay()
    alice = await join(relay, card("alice"))
    await join(relay, card("bob"))
    attached = [AttachmentRef(attachment_id="missing")]

    with pytest.raises(AgentJamError, match="No upload missing by alice"):
        await alice.connection.send(proposal_to("bob", "t", attachments=attached))


@pytest.mark.usefixtures("first_run_now")
async def test_stops_running_once_the_requester_ends_it() -> None:
    relay = MemoryRelay()
    reporter = await join(relay, card("reporter"))
    alice = await join(relay, card("alice"))
    await alice.connection.send(proposal_to("reporter", "digest", cron=DAILY))
    await reporter.connection.send(accept_of("alice", "digest"))
    await flush()
    await reporter.connection.send(
        CompleteEnvelope(id="c1", to="alice", task_id="digest:1")
    )

    await alice.connection.send(
        ScheduleEndEnvelope(
            id="end", to="reporter", schedule_id="digest", reason="Done"
        )
    )
    await asyncio.sleep(0.2)

    recurs = [
        envelope for envelope in reporter.inbox if isinstance(envelope, RecurEnvelope)
    ]
    assert [recur.task_id for recur in recurs] == ["digest:1"]
    assert reporter.list_types()[-1] == "schedule.end"


@pytest.mark.usefixtures("first_run_now")
async def test_forgets_a_proposed_schedule_on_disconnect_and_leaves_others_alone() -> (
    None
):
    relay = MemoryRelay()
    reporter = await join(relay, card("reporter"))
    alice = await join(relay, card("alice"))
    carol = await join(relay, card("carol"))

    await alice.connection.send(proposal_to("reporter", "alice-digest", cron=DAILY))
    await carol.connection.send(proposal_to("reporter", "carol-digest", cron=DAILY))
    await reporter.connection.send(accept_of("carol", "carol-digest"))
    await flush()
    await alice.connection.close()
    await flush()

    assert reporter.list_types() == [
        "task.propose",
        "task.propose",
        "task.recur",
        "disconnect",
    ]

    await carol.connection.close()


async def accept_on_one_session(**fields: Any) -> tuple[Joined, list[Joined]]:
    """Connects two "reporter" sessions and "alice", and has the one that gets her proposal accept it."""
    relay = MemoryRelay()
    sessions = [
        await join(relay, card("reporter", [TRIAGE])),
        await join(relay, card("reporter", [TRIAGE])),
    ]
    alice = await join(relay, card("alice"))
    await alice.connection.send(proposal_to("reporter", "digest", **fields))
    await flush()
    holder, _ = find_receiver(sessions, "task.propose")
    await holder.connection.send(accept_of("alice", "digest"))
    await flush()

    return alice, sessions


async def test_starts_a_trigger_run_once_per_fired_or_dispatched_event() -> None:
    alice, sessions = await accept_on_one_session(skill="triage", trigger=EMAIL)
    watcher, _ = find_receiver(sessions, "schedule.start")
    fire = TriggerFireDraft(
        id="f", to="alice", schedule_id="digest", event_id="e1", summary="Mail"
    )

    await watcher.connection.send(fire)
    await watcher.connection.send(fire)
    await watcher.connection.send(
        TriggerSubscribeDraft(
            id="s", to="alice", schedule_id="digest", event_keys=["inbox"]
        )
    )
    await watcher.connection.send(
        DispatchDraft(id="d", event_keys=["inbox"], event_id="e2", summary="More mail")
    )
    await flush()

    recurs = [
        envelope for envelope in alice.inbox if isinstance(envelope, RecurEnvelope)
    ]
    assert [(recur.task_id, recur.event_id) for recur in recurs] == [
        ("digest:1", "e1"),
        ("digest:2", "e2"),
    ]


async def test_refuses_trigger_subscriptions_for_a_cron_or_someone_elses_schedule() -> (
    None
):
    relay = MemoryRelay()
    reporter = await join(relay, card("reporter"))
    alice = await join(relay, card("alice"))
    await alice.connection.send(proposal_to("reporter", "digest", cron=DAILY))
    await reporter.connection.send(accept_of("alice", "digest"))
    subscribe = TriggerSubscribeDraft(
        id="s", to="alice", schedule_id="digest", event_keys=["k"]
    )

    with pytest.raises(
        AgentJamError,
        match='"reporter" runs no active trigger schedule "digest" for "alice"',
    ):
        await reporter.connection.send(subscribe)

    with pytest.raises(
        AgentJamError,
        match='"alice" runs no active trigger schedule "digest" for "reporter"',
    ):
        await alice.connection.send(subscribe.model_copy(update={"to": "reporter"}))

    await alice.connection.close()


async def test_delivers_a_preparation_without_the_input_run_mode_and_attachments_its_skills_work_needs() -> (
    None
):
    relay = MemoryRelay()
    triage = TRIAGE.model_copy(
        update={
            "runs_as": ["trigger"],
            "input_schema": {
                "type": "object",
                "properties": {"folder": {"type": "string"}},
                "required": ["folder"],
            },
            "attachments": AttachmentRequirements(
                must_include={
                    "rules": AttachmentRequirement(
                        description="Rules", any_of=[AttachmentMatch(extension=".txt")]
                    )
                }
            ),
        }
    )
    inbox = await join(relay, card("inbox", [triage]))
    alice = await join(relay, card("alice"))

    await alice.connection.send(proposal_to("inbox", "p", skill="triage", prepare=True))
    await flush()

    [prepared] = inbox.inbox
    assert isinstance(prepared, ProposeEnvelope)
    assert (prepared.id, prepared.prepare) == ("p", True)


async def test_refuses_a_preparation_of_a_skill_the_agent_doesnt_have() -> None:
    relay = MemoryRelay()
    await join(relay, card("inbox"))
    alice = await join(relay, card("alice"))

    await alice.connection.send(proposal_to("inbox", "p", skill="triage", prepare=True))
    await flush()

    [refused] = alice.inbox
    assert isinstance(refused, RejectEnvelope)
    assert (refused.reply_to, refused.reason) == ("p", '"inbox" has no "triage" skill')


async def test_refuses_a_schedule_with_a_follow_up() -> None:
    relay = MemoryRelay()
    await join(relay, card("reporter"))
    alice = await join(relay, card("alice"))
    then = ScheduleFollowUp(
        when=FollowUpCondition(condition="Any bugs?"), to="carol", skill="fix"
    )

    with pytest.raises(
        AgentJamError,
        match="MemoryRelay doesn't run schedule follow-ups, so propose the schedule without then",
    ):
        await alice.connection.send(
            proposal_to("reporter", "digest", cron=DAILY, then=then)
        )


PART_OF_T = ParentRef(kind="task", requester="alice", id="t")

GITHUB = ProposalAction(
    kind="oauth", provider="github", url="https://github.test/authorize"
)


async def delegate_chain(relay: MemoryRelay) -> tuple[Joined, Joined, Joined]:
    """Has "alice" give "bob" task "t", which "bob" accepts and delegates to "carol" as task "c"."""
    alice = await join(relay, card("alice"))
    bob = await join(relay, card("bob"))
    carol = await join(relay, card("carol"))
    await alice.connection.send(proposal_to("bob", "t"))
    await bob.connection.send(accept_of("alice", "t"))
    await bob.connection.send(proposal_to("carol", "c", parent=PART_OF_T))
    await flush()

    return alice, bob, carol


def list_copied(joined: Joined) -> list[list[tuple[str, str]]]:
    return [
        [(action.provider, action.status) for action in envelope.actions]
        for envelope in joined.inbox
        if isinstance(envelope, ActionsEnvelope)
    ]


async def test_mirrors_a_delegated_tasks_actions_onto_the_task_above_it() -> None:
    relay = MemoryRelay()
    alice, _, carol = await delegate_chain(relay)

    await carol.connection.send(
        RequireEnvelope(id="req", to="bob", reply_to="c", actions=[GITHUB])
    )
    await carol.connection.send(
        ConnectionReadyEnvelope(
            id="ready", to="bob", proposal_id="c", provider="github"
        )
    )
    await flush()

    assert list_copied(alice) == [[("github", "pending")], [("github", "completed")]]


async def test_numbers_the_revisions_of_each_keyed_artifact() -> None:
    relay = MemoryRelay()
    alice = await join(relay, card("alice"))
    bob = await join(relay, card("bob"))
    await alice.connection.send(proposal_to("bob", "t"))
    keyed = ArtifactEnvelope(
        id="a1",
        to="alice",
        task_id="t",
        artifact_id="a1",
        kind="text",
        chunk="",
        last=False,
        key="report",
    )

    await bob.connection.send(keyed)
    await bob.connection.send(keyed.model_copy(update={"id": "a1-end", "last": True}))
    await bob.connection.send(
        keyed.model_copy(update={"id": "a2", "artifact_id": "a2"})
    )
    await flush()

    revisions = [
        envelope.revision
        for envelope in alice.inbox
        if isinstance(envelope, ArtifactEnvelope)
    ]
    assert revisions == [1, 1, 2]


GRAFANA = ConnectionCard(
    provider="grafana",
    scopes={},
    kind="secret",
    fields=[],
    allow=[AllowedRequest(method="GET", path="/api/**")],
)

QUERY = SkillCard(name="query", description="Queries dashboards", connections=[GRAFANA])

GRANT = SecretGrant(requester="alice", id="t", provider="grafana")


async def propose_query(relay: MemoryRelay) -> Joined:
    """Has "alice" propose a "query" task to "reporter", whose skill holds a secret Grafana connection."""
    reporter = await join(relay, card("reporter", [QUERY]))
    alice = await join(relay, card("alice"))
    await alice.connection.send(proposal_to("reporter", "t", skill="query"))
    await flush()

    return reporter


async def test_sends_requests_through_a_secret_stub() -> None:
    def answer(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"url": str(request.url)})

    relay = MemoryRelay(secrets={"grafana": SecretStub(fetch=answer)})
    reporter = await propose_query(relay)
    credentials = reporter.connection.credentials

    held = await credentials.authorize(GRANT)
    config = await credentials.config(GRANT)
    relative = await credentials.fetch(GRANT, httpx.Request("GET", "/api/dashboards"))
    absolute = await credentials.fetch(
        GRANT, httpx.Request("GET", "https://acme.grafana.net/api/search")
    )

    assert held is None
    assert config == {"baseUrl": "https://grafana.test/"}
    assert relative.json() == {"url": "https://grafana.test/api/dashboards"}
    assert absolute.json() == {"url": "https://acme.grafana.net/api/search"}


async def test_answers_a_stubbed_request_with_an_empty_200_by_default() -> None:
    relay = MemoryRelay(
        secrets={"grafana": SecretStub(base_url="https://grafana.test/base")}
    )
    reporter = await propose_query(relay)
    credentials = reporter.connection.credentials
    await credentials.authorize(GRANT)

    response = await credentials.fetch(GRANT, httpx.Request("GET", "/api/x"))

    assert response.status_code == 200
    assert str(response.request.url) == "https://grafana.test/base/api/x"


async def test_refuses_a_credential_it_holds_no_stub_for() -> None:
    relay = MemoryRelay()
    reporter = await propose_query(relay)

    with pytest.raises(
        AgentJamError, match="holds no grafana credential, so pass a stub"
    ):
        await reporter.connection.credentials.authorize(GRANT)
