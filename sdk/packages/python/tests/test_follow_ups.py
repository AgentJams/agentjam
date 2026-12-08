import asyncio
import base64
import logging
from dataclasses import dataclass
from datetime import datetime
from typing import Any

import pytest
from pydantic import BaseModel

from agentjam import (
    Agent,
    AgentJamError,
    ConnectOptions,
    Cron,
    FollowUp,
    FollowUpCondition,
    FollowUpFailedError,
    IncomingMessage,
    IncomingTask,
    MemoryRelay,
    OutgoingTask,
    ParentRef,
    Proposal,
    RecapOmission,
    RemoteFile,
    Schedule,
    ScheduleFollowUp,
    Skill,
    SkillContext,
    TaskOutput,
    TaskRecap,
    Verdict,
    accept,
    artifact,
    find_recapped_file,
)
from agentjam._files import File
from agentjam._protocol import (
    AcceptEnvelope,
    CollectDraft,
    CompleteEnvelope,
    FailEnvelope,
    FollowUpEnvelope,
    ProposeEnvelope,
    RecappedArtifactRef,
    RecurEnvelope,
    TaskRecapRef,
    UpdateEnvelope,
)
from agentjam._types import RecappedText
from tests.helpers import (
    ManualRelay,
    deliver_soon,
    flush,
    launch,
    take_first,
    wait_until,
)
from tests.scripted_relay import ScriptedRelay

DAILY = Cron(expression="0 9 * * *")

CREATED_AT = "2026-01-05T08:00:00.000Z"

ENDED_AT = "2026-01-05T08:01:00.000Z"


class Topic(BaseModel):
    topic: str


DRAFT = Skill(name="draft", description="Draft a post", input=Topic)


@dataclass
class Writing:
    network: ScriptedRelay
    writer: Agent
    alice: Agent
    proposals: list[Proposal]
    tasks: list[IncomingTask]


async def connect_writer() -> Writing:
    """Connects "alice" and a "writer" that drafts a post and its notes, keeping each proposal and task it gets."""
    network = ScriptedRelay()
    proposals: list[Proposal] = []
    tasks: list[IncomingTask] = []

    def approve(proposal: Proposal, context: SkillContext) -> Verdict:
        proposals.append(proposal)

        return accept()

    async def write(task: IncomingTask, agent: Agent) -> TaskOutput:
        tasks.append(task)
        await task.update("Outlining")

        return [
            artifact(f"Post {len(tasks)}", key="post"),
            File(b"notes", "notes.txt", "text/plain"),
        ]

    writer = await launch(
        "writer", network=network, skills=[DRAFT], on_proposal=approve, on_task=write
    )

    alice = await launch("alice", network=network)

    return Writing(network, writer, alice, proposals, tasks)


def construct_recap(task_id: str) -> TaskRecapRef:
    """A recap of a drafted post with its notes, as a relay keeps it."""
    return TaskRecapRef(
        task_id=task_id,
        requester="alice",
        text="Draft a post",
        skill="draft",
        input={"topic": "otters"},
        attachments=[],
        status="completed",
        updates=["Outlining"],
        artifacts=[
            RecappedArtifactRef(
                artifact_id="notes",
                kind="file",
                name="notes.txt",
                mime_type="text/plain",
                url=f"data:text/plain;base64,{base64.b64encode(b'notes').decode()}",
                size=5,
            ),
            RecappedArtifactRef(
                artifact_id="post", kind="text", key="post", text="Post 1"
            ),
        ],
        history=[],
        created_at=CREATED_AT,
        ended_at=ENDED_AT,
    )


async def test_give_the_executor_the_relays_recap_of_the_task_they_follow() -> None:
    writing = await connect_writer()
    topic = {"topic": "otters"}

    first = await writing.alice.propose(
        "writer", "Draft a post", skill="draft", input=topic
    )
    await first.result()
    writing.network.recap_next(construct_recap(first.id))
    second = await writing.alice.propose(
        "writer", "Make it shorter", skill="draft", input=topic, follows=first.id
    )
    await second.result()

    previous = writing.tasks[1].previous
    proposed = writing.proposals[1].previous
    assert previous is not None
    assert proposed is not None
    notes, post = previous.artifacts

    assert writing.tasks[0].previous is None
    assert writing.proposals[1].follows == first.id
    assert (proposed.id, proposed.text) == (first.id, "Draft a post")
    assert (
        previous.id,
        previous.requester,
        previous.skill,
        previous.input,
        previous.status,
        previous.updates,
        previous.created_at,
        previous.ended_at,
    ) == (
        first.id,
        "alice",
        "draft",
        {"topic": "otters"},
        "completed",
        ["Outlining"],
        datetime.fromisoformat(CREATED_AT),
        datetime.fromisoformat(ENDED_AT),
    )
    assert isinstance(notes, RemoteFile)
    assert (notes.name, notes.mime_type) == ("notes.txt", "text/plain")
    assert isinstance(post, RecappedText)
    assert (post.text, post.key) == ("Post 1", "post")
    assert await notes.text() == "notes"


async def test_get_a_memory_relays_own_recap_of_the_task_they_follow() -> None:
    writing = await connect_writer()
    topic = {"topic": "otters"}

    first = await writing.alice.propose(
        "writer", "Draft a post", skill="draft", input=topic
    )
    await first.result()
    second = await writing.alice.propose(
        "writer", "Make it shorter", skill="draft", input=topic, follows=first.id
    )
    await second.result()
    third = await writing.alice.propose(
        "writer", "Shorter still", skill="draft", input=topic, follows=second.id
    )
    await third.result()

    previous = writing.tasks[1].previous
    chained = writing.tasks[2].previous
    assert previous is not None
    assert chained is not None
    notes, post = previous.artifacts

    assert (
        previous.id,
        previous.text,
        previous.skill,
        previous.input,
        previous.status,
        previous.updates,
    ) == (first.id, "Draft a post", "draft", topic, "completed", ["Outlining"])
    assert isinstance(notes, RemoteFile)
    assert (notes.name, notes.mime_type) == ("notes.txt", "text/plain")
    assert isinstance(post, RecappedText)
    assert (post.text, post.key) == ("Post 1", "post")
    assert chained.follow_up == FollowUp(previous=first.id, root=first.id, round=1)
    assert await notes.text() == "notes"


async def test_follow_ups_from_a_memory_relay_merge_the_input_fields_they_name_over_their_earlier_tasks_input() -> (
    None
):
    class StyledTopic(Topic):
        tone: str

    network = MemoryRelay()
    inputs: list[Any] = []

    async def write(task: IncomingTask, agent: Agent) -> TaskOutput:
        inputs.append(task.input)

        return "Post"

    styled = Skill(name="draft", description="Draft a post", input=StyledTopic)
    await launch("writer", network=network, skills=[styled], on_task=write)
    alice = await launch("alice", network=network)

    first = await alice.propose(
        "writer",
        "Draft a post",
        skill="draft",
        input={"topic": "otters", "tone": "formal"},
    )
    await first.result()
    second = await alice.propose(
        "writer",
        "Make it casual",
        skill="draft",
        input={"tone": "casual"},
        follows=first.id,
    )
    await second.result()
    third = await alice.propose(
        "writer", "Make it shorter", skill="draft", follows=second.id
    )
    await third.result()

    assert inputs == [
        StyledTopic(topic="otters", tone="formal"),
        StyledTopic(topic="otters", tone="casual"),
        StyledTopic(topic="otters", tone="casual"),
    ]


async def test_follow_ups_know_their_chains_first_task_as_chain_root() -> None:
    writing = await connect_writer()
    topic = {"topic": "otters"}

    first = await writing.alice.propose(
        "writer", "Draft a post", skill="draft", input=topic
    )
    await first.result()
    second = await writing.alice.propose(
        "writer", "Make it shorter", skill="draft", input=topic, follows=first.id
    )
    await second.result()
    third = await writing.alice.propose(
        "writer", "Shorter still", skill="draft", input=topic, follows=second.id
    )
    await third.result()

    assert [task.chain.root for task in writing.tasks] == [first.id] * 3


async def test_recaps_carry_what_the_relays_recap_left_out_or_nothing_when_it_doesnt_say() -> (
    None
):
    writing = await connect_writer()
    topic = {"topic": "otters"}
    omitted = [
        RecapOmission(kind="artifact", name="bundle.json", count=2),
        RecapOmission(kind="message_file", name="brief.pdf", count=1),
    ]

    first = await writing.alice.propose(
        "writer", "Draft a post", skill="draft", input=topic
    )
    await first.result()
    writing.network.recap_next(
        construct_recap(first.id).model_copy(update={"omitted": omitted})
    )
    second = await writing.alice.propose(
        "writer", "Make it shorter", skill="draft", input=topic, follows=first.id
    )
    await second.result()
    writing.network.recap_next(construct_recap(second.id))
    third = await writing.alice.propose(
        "writer", "Shorter still", skill="draft", input=topic, follows=second.id
    )
    await third.result()

    assert writing.proposals[1].previous is not None
    assert writing.proposals[1].previous.omitted == omitted
    assert writing.tasks[1].previous is not None
    assert writing.tasks[1].previous.omitted == omitted
    assert writing.tasks[2].previous is not None
    assert writing.tasks[2].previous.omitted == []


async def test_find_recapped_file_finds_a_file_the_earlier_task_produced_by_its_name() -> (
    None
):
    writing = await connect_writer()
    topic = {"topic": "otters"}

    first = await writing.alice.propose(
        "writer", "Draft a post", skill="draft", input=topic
    )
    await first.result()
    writing.network.recap_next(construct_recap(first.id))
    second = await writing.alice.propose(
        "writer", "Make it shorter", skill="draft", input=topic, follows=first.id
    )
    await second.result()

    notes = find_recapped_file(writing.tasks[1].previous, "notes.txt")

    assert notes is not None
    assert notes.name == "notes.txt"
    assert find_recapped_file(writing.tasks[1].previous, "post") is None
    assert find_recapped_file(writing.tasks[0].previous, "notes.txt") is None
    assert await notes.text() == "notes"


async def recap_from_memory_relay(output: TaskOutput, *, updates: int = 0) -> TaskRecap:
    """Has a "writer" on a `MemoryRelay` post `updates` progress updates and return `output`, then recaps that task."""
    network = MemoryRelay()
    tasks: list[IncomingTask] = []
    topic = {"topic": "otters"}

    async def write(task: IncomingTask, agent: Agent) -> TaskOutput:
        tasks.append(task)
        for step in range(1, updates + 1):
            await task.update(f"Step {step}")

        return output

    await launch("writer", network=network, skills=[DRAFT], on_task=write)
    alice = await launch("alice", network=network)

    first = await alice.propose("writer", "Draft a post", skill="draft", input=topic)
    await first.result()
    second = await alice.propose(
        "writer", "Make it shorter", skill="draft", input=topic, follows=first.id
    )
    await second.result()

    assert tasks[1].previous is not None

    return tasks[1].previous


async def test_recaps_from_a_memory_relay_keep_the_latest_20_updates_and_artifacts_listing_what_they_left_out() -> (
    None
):
    previous = await recap_from_memory_relay(
        [
            artifact("First note", name="first.txt"),
            *[
                artifact(f"Note {index}", name=f"note-{index}.txt")
                for index in range(19)
            ],
            artifact("Outline", name="post.md", key="post"),
            artifact("Draft", name="post.md", key="post"),
            artifact("x" * 20_001, name="post.md", key="post"),
        ],
        updates=23,
    )

    [post, *_, oldest] = previous.artifacts

    assert previous.updates == [f"Step {step}" for step in range(4, 24)]
    assert len(previous.artifacts) == 20
    assert isinstance(post, RecappedText)
    assert (post.name, post.text, post.length, post.truncated) == (
        "post.md",
        "x" * 2_000,
        20_001,
        True,
    )
    assert oldest.name == "note-0.txt"
    assert previous.omitted == [
        RecapOmission(kind="artifact", name="post.md", count=2),
        RecapOmission(kind="artifact", name="first.txt", count=1),
        RecapOmission(kind="update", count=3),
    ]


async def test_recaps_from_a_memory_relay_keep_each_keyed_updates_latest_revision_where_it_first_appeared() -> (
    None
):
    network = MemoryRelay()
    tasks: list[IncomingTask] = []
    topic = {"topic": "otters"}

    async def write(task: IncomingTask, agent: Agent) -> str:
        tasks.append(task)
        outline = await task.update("Outlining", status="working")
        await task.update("Checking facts", group="fact-checker")
        await outline.complete("Outlined")

        return "Post"

    await launch("writer", network=network, skills=[DRAFT], on_task=write)
    alice = await launch("alice", network=network)

    first = await alice.propose("writer", "Draft a post", skill="draft", input=topic)
    await first.result()
    second = await alice.propose(
        "writer", "Make it shorter", skill="draft", input=topic, follows=first.id
    )
    await second.result()

    assert tasks[1].previous is not None
    assert tasks[1].previous.updates == ["Outlined", "fact-checker: Checking facts"]


async def test_recaps_from_a_memory_relay_mark_a_long_text_cut_short_as_truncated_without_listing_it_as_left_out() -> (
    None
):
    previous = await recap_from_memory_relay("x" * 20_001)

    [text] = previous.artifacts

    assert isinstance(text, RecappedText)
    assert text.truncated
    assert previous.omitted == []


def describe_text(recapped: object) -> tuple[str | None, int, int | None, bool]:
    assert isinstance(recapped, RecappedText)

    return (recapped.name, len(recapped.text), recapped.length, recapped.truncated)


async def test_recaps_from_a_memory_relay_keep_texts_of_up_to_20_000_characters_whole_within_100_000_in_all_previewing_the_rest() -> (
    None
):
    previous = await recap_from_memory_relay(
        [artifact("x" * 20_000, name=f"part-{index}.md") for index in range(6)]
    )

    assert [describe_text(recapped) for recapped in previous.artifacts] == [
        *[(f"part-{index}.md", 20_000, 20_000, False) for index in range(5, 0, -1)],
        ("part-0.md", 2_000, 20_000, True),
    ]


async def test_recaps_from_a_memory_relay_count_characters_rather_than_bytes() -> None:
    [recapped] = (await recap_from_memory_relay("😀" * 20_001)).artifacts

    assert isinstance(recapped, RecappedText)
    assert (recapped.text, recapped.length, recapped.truncated) == (
        "😀" * 2_000,
        20_001,
        True,
    )


async def test_recapped_texts_cut_short_read_whole_with_read() -> None:
    text = "😀" * 20_001 + "!"

    [recapped] = (await recap_from_memory_relay(text)).artifacts

    assert isinstance(recapped, RecappedText)
    assert await recapped.read() == text


async def test_recapped_texts_kept_whole_read_with_read_without_asking_the_relay() -> (
    None
):
    writing = await connect_writer()
    topic = {"topic": "otters"}

    first = await writing.alice.propose(
        "writer", "Draft a post", skill="draft", input=topic
    )
    await first.result()
    writing.network.recap_next(construct_recap(first.id))
    second = await writing.alice.propose(
        "writer", "Make it shorter", skill="draft", input=topic, follows=first.id
    )
    await second.result()

    assert writing.tasks[1].previous is not None
    [post] = [
        recapped
        for recapped in writing.tasks[1].previous.artifacts
        if isinstance(recapped, RecappedText)
    ]

    assert await post.read() == "Post 1"


async def test_recapped_texts_cut_short_fail_read_when_the_relay_cant_read_texts() -> (
    None
):
    relay = ManualRelay()
    tasks: list[IncomingTask] = []

    def shorten(task: IncomingTask, agent: Agent) -> str:
        tasks.append(task)

        return "Shorter"

    await launch("writer", network=relay, on_task=shorten)
    cut = RecappedArtifactRef(
        artifact_id="post", kind="text", text="Pos", length=6, truncated=True
    )
    proposal = ProposeEnvelope(
        id="t2",
        sender="alice",
        to="writer",
        text="Make it shorter",
        previous=construct_recap("t1").model_copy(update={"artifacts": [cut]}),
    )

    delivery = deliver_soon(relay, proposal)
    await wait_until(lambda: bool(tasks))
    await delivery

    assert tasks[0].previous is not None
    [post] = tasks[0].previous.artifacts

    assert isinstance(post, RecappedText)
    assert (post.text, post.length, post.truncated) == ("Pos", 6, True)
    with pytest.raises(
        AgentJamError, match="The relay can't read text artifact post whole"
    ):
        await post.read()


async def test_messages_about_a_task_carry_the_relays_recap_of_it_to_its_executor() -> (
    None
):
    network = ScriptedRelay()
    messages: list[IncomingMessage] = []

    def note(message: IncomingMessage, agent: Agent) -> str:
        messages.append(message)

        return "Noted"

    await launch(
        "writer",
        network=network,
        on_task=lambda task, agent: "Post",
        on_message=note,
    )
    alice = await launch("alice", network=network)

    task = await alice.propose("writer", "Draft a post")
    await task.result()
    network.recap_next(construct_recap(task.id))
    await alice.send("writer", "Why so long?", task_id=task.id)

    [message] = messages
    assert message.task is not None
    notes, post = message.task.artifacts

    assert (message.task.id, message.task.status) == (task.id, "completed")
    assert isinstance(notes, RemoteFile)
    assert isinstance(post, RecappedText)
    assert post.text == "Post 1"


THEN = ScheduleFollowUp(
    when=FollowUpCondition(condition="it found a bug"),
    to="carol",
    skill="triage",
    text="File the bug",
)

COMPLETED = CompleteEnvelope(
    id="s1:1:then:complete", sender="carol", to="alice", task_id="s1:1:then"
)


def construct_follow_up(**fields: Any) -> FollowUpEnvelope:
    return FollowUpEnvelope(
        **{
            "id": "s1:1:then:notice",
            "sender": "carol",
            "to": "alice",
            "schedule_id": "s1",
            "run_id": "s1:1",
            "skill": "triage",
            "task_id": "s1:1:then",
            **fields,
        }
    )


@dataclass
class Followed:
    relay: ManualRelay
    schedule: Schedule


async def schedule_with_follow_up(options: ConnectOptions | None = None) -> Followed:
    relay = ManualRelay()
    agent = await launch("alice", network=relay, **(options or {}))

    scheduled = asyncio.create_task(
        agent.schedule(
            "scanner",
            "Scan the repo",
            skill="scan",
            cron=DAILY,
            then=THEN,
            idempotency_key="s1",
        )
    )

    await wait_until(lambda: len(relay.sent) == 1)
    await relay.deliver(
        AcceptEnvelope(id="s1:accept", sender="scanner", to="alice", reply_to="s1")
    )

    return Followed(relay, await scheduled)


async def test_schedule_follow_ups_are_proposed_along_with_the_schedule() -> None:
    followed = await schedule_with_follow_up()

    proposal = followed.relay.sent[0]
    assert isinstance(proposal, ProposeEnvelope)
    assert (proposal.id, proposal.to, proposal.cron, proposal.then) == (
        "s1",
        "scanner",
        DAILY,
        THEN,
    )


async def test_schedule_follow_ups_are_streamed_once_the_relay_proposes_one() -> None:
    followed = await schedule_with_follow_up()
    read = asyncio.create_task(take_first(followed.schedule.follow_ups()))

    await flush()
    await followed.relay.deliver(construct_follow_up())
    follow_up = await read

    assert follow_up is not None
    assert (follow_up.id, follow_up.to) == ("s1:1:then", "carol")

    await followed.relay.deliver(COMPLETED)

    assert await follow_up.result() == []


async def test_schedule_follow_ups_go_to_on_follow_up_while_nothing_reads_their_schedules() -> (
    None
):
    handed: list[OutgoingTask] = []
    followed = await schedule_with_follow_up(
        {"on_follow_up": lambda task, agent: handed.append(task)}
    )

    await flush()
    await followed.relay.deliver(construct_follow_up())
    await wait_until(lambda: len(handed) == 1)

    assert (handed[0].id, handed[0].to) == ("s1:1:then", "carol")


async def test_schedule_follow_ups_are_tracked_so_their_progress_is_never_canceled() -> (
    None
):
    followed = await schedule_with_follow_up()

    await followed.relay.deliver(construct_follow_up())
    await followed.relay.deliver(
        UpdateEnvelope(
            id="u1", sender="carol", to="alice", task_id="s1:1:then", text="Filing it"
        )
    )

    assert all(draft.type != "task.cancel" for draft in followed.relay.sent)


async def test_schedule_follow_ups_go_to_on_follow_up_when_no_schedule_follows_them() -> (
    None
):
    relay = ManualRelay()
    followed: list[OutgoingTask] = []

    def record(task: OutgoingTask, agent: Agent) -> None:
        followed.append(task)

    await launch("alice", network=relay, on_follow_up=record)

    await relay.deliver(construct_follow_up())

    await wait_until(lambda: len(followed) == 1)
    assert (followed[0].id, followed[0].to) == ("s1:1:then", "carol")


@pytest.mark.parametrize(
    ("ending", "logged"),
    [
        (COMPLETED, "Follow-up s1:1:then with carol completed with 0 artifacts"),
        (
            FailEnvelope(
                id="s1:1:then:fail",
                sender="carol",
                to="alice",
                task_id="s1:1:then",
                error="Out of ideas",
            ),
            "Follow-up s1:1:then with carol failed: Out of ideas",
        ),
    ],
)
async def test_schedule_follow_ups_no_schedule_follows_are_logged_by_default(
    ending: CompleteEnvelope | FailEnvelope,
    logged: str,
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.INFO, logger="agentjam")
    relay = ManualRelay()
    await launch("alice", network=relay)

    await relay.deliver(construct_follow_up())
    await relay.deliver(ending)

    await wait_until(lambda: logged in caplog.messages)


async def test_schedule_follow_ups_that_couldnt_be_proposed_are_reported_to_on_error() -> (
    None
):
    errors: list[Exception] = []
    followed = await schedule_with_follow_up({"on_error": errors.append})

    await followed.relay.deliver(
        construct_follow_up(task_id=None, error="carol is offline")
    )

    failure = errors[-1]
    assert isinstance(failure, FollowUpFailedError)
    assert (failure.agent, failure.schedule_id, failure.run_id, str(failure)) == (
        "carol",
        "s1",
        "s1:1",
        "Run s1:1 of schedule s1 wasn't followed up with carol: carol is offline",
    )

    await followed.schedule.end()

    assert await take_first(followed.schedule.follow_ups()) is None


async def test_schedule_follow_ups_are_prepared_by_the_schedules_executor() -> None:
    relay = ManualRelay()
    await launch(
        "scanner",
        network=relay,
        skills=[Skill(name="scan", description="Scans a repo")],
        on_task=lambda task, agent: "No bugs",
    )

    deliver_soon(
        relay,
        ProposeEnvelope(
            id="s1",
            sender="alice",
            to="scanner",
            text="Scan the repo",
            skill="scan",
            cron=DAILY,
            then=THEN,
        ),
    )

    await wait_until(
        lambda: any(
            isinstance(draft, ProposeEnvelope)
            and (draft.to, draft.skill, draft.prepare, draft.parent)
            == (
                "carol",
                "triage",
                True,
                ParentRef(kind="schedule", requester="alice", id="s1"),
            )
            for draft in relay.sent
        )
    )


def construct_run(number: int) -> RecurEnvelope:
    return RecurEnvelope(
        id=f"s1:{number}:notice",
        sender="alice",
        to="scanner",
        schedule_id="s1",
        task_id=f"s1:{number}",
        run=number,
        text="Scan the repo",
    )


def construct_completion(number: int) -> CompleteEnvelope:
    return CompleteEnvelope(
        id=f"s1:{number}:complete", sender="scanner", to="alice", task_id=f"s1:{number}"
    )


async def test_schedule_runs_are_collected_once_they_end_and_the_loop_reading_them_moves_on() -> (
    None
):
    followed = await schedule_with_follow_up()
    runs = aiter(followed.schedule.runs())

    def list_collected() -> list[str | None]:
        return [
            draft.task_id
            for draft in followed.relay.sent
            if isinstance(draft, CollectDraft)
        ]

    await followed.relay.deliver(construct_run(1))
    await followed.relay.deliver(construct_run(2))
    first = await anext(runs)
    await followed.relay.deliver(construct_completion(1))
    await first.result()
    await flush()
    held = list_collected()

    await anext(runs)
    await followed.relay.deliver(construct_completion(2))
    await flush()
    moved = list_collected()

    await runs.aclose()  # type: ignore[attr-defined]
    await flush()

    assert held == []
    assert moved == ["s1:1"]
    assert list_collected() == ["s1:1", "s1:2"]
