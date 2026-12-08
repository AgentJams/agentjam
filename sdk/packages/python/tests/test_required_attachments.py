from collections.abc import AsyncGenerator
from dataclasses import replace

import pytest

from agentjam import (
    Agent,
    AgentJamError,
    AttachmentMatch,
    AttachmentRequirement,
    AttachmentRequirements,
    IncomingTask,
    MemoryRelay,
    Proposal,
    RemoteFile,
    Skill,
    SkillContext,
    TaskOutput,
    TaskRejectedError,
    accept,
    create,
    reject,
)
from agentjam._files import File
from agentjam._protocol import DeliveredEnvelope
from tests.helpers import launch, list_texts

RESUME = AttachmentRequirement(
    description="Your CV",
    any_of=[AttachmentMatch(extension=".pdf")],
    or_previous_artifact=True,
)

SUMMARIZE = Skill(
    name="summarize",
    description="Summarizes a CV",
    attachments=AttachmentRequirements(must_include={"resume": RESUME}),
    perform=lambda task, context: "Summarized",
)


def json(name: str) -> File:
    return File(b"{}", name, "application/json")


def edit_source(task: IncomingTask, context: SkillContext) -> TaskOutput:
    if task.included["source"].name == "draft.json":
        return json("v1.json")

    return f"Edited {task.included['source'].name}"


EDIT = Skill(
    name="edit",
    description="Edits an explainer",
    attachments=AttachmentRequirements(
        must_include={
            "source": AttachmentRequirement(
                description="The project.json of an explainer, or a video, to edit",
                any_of=[
                    AttachmentMatch(extension=".json"),
                    AttachmentMatch(mime_type="video/*"),
                ],
                or_previous_artifact=True,
            )
        }
    ),
    perform=edit_source,
)


def file_of(name: str = "file", mime_type: str | None = None) -> RemoteFile:
    async def open_stream() -> AsyncGenerator[bytes, None]:
        yield b""

    return RemoteFile(id=name, name=name, mime_type=mime_type, open_stream=open_stream)


async def serve_bob(skills: list[Skill]) -> tuple[Agent, Agent]:
    """Connects a "bob" with `skills` on a fresh relay, along with an "alice" to propose to it."""
    network = MemoryRelay()
    bob = await launch("bob", network=network, skills=skills)
    alice = await launch("alice", network=network)

    return bob, alice


def propose_summary(attachments: list[RemoteFile]) -> Proposal:
    return Proposal(
        sender="alice",
        principal="guest:alice",
        text="Summarize my CV",
        skill="summarize",
        attachments=attachments,
    )


async def create_bob(must_include: dict[str, AttachmentRequirement]) -> None:
    attachments = AttachmentRequirements(must_include=must_include)
    skill = replace(SUMMARIZE, attachments=attachments)

    await create("bob", network=MemoryRelay(), skills=[skill])


async def test_are_published_on_the_skills_card() -> None:
    bob, _ = await serve_bob([SUMMARIZE])

    assert bob.card.skills[0].to_wire()["attachments"] == {
        "mustInclude": {
            "resume": {
                "description": "Your CV",
                "anyOf": [{"extension": ".pdf"}],
                "orPreviousArtifact": True,
            }
        }
    }


async def test_check_proposal_refuses_a_proposal_without_them_listing_each_it_misses() -> (
    None
):
    letter = AttachmentRequirement(
        description="A cover letter",
        any_of=[
            AttachmentMatch(extension=".pdf"),
            AttachmentMatch(extension=".docx"),
            AttachmentMatch(mime_type="application/msword"),
        ],
    )
    attachments = AttachmentRequirements(
        must_include={"resume": RESUME, "letter": letter}
    )
    bob, _ = await serve_bob([replace(SUMMARIZE, attachments=attachments)])

    assert bob.check_proposal(propose_summary([])) == reject(
        'The "summarize" skill needs attachments the proposal doesn\'t include: '
        '"resume" (Your CV), which accepts .pdf or a matching file the followed-up task delivered; '
        '"letter" (A cover letter), which accepts .pdf, .docx or application/msword'
    )


async def test_match_extensions_in_any_case_and_mime_types_by_wildcard() -> None:
    bob, _ = await serve_bob([EDIT])

    def propose_edit(file: RemoteFile) -> Proposal:
        return Proposal(
            sender="alice",
            principal="guest:alice",
            text="Edit",
            skill="edit",
            attachments=[file],
        )

    assert bob.check_proposal(propose_edit(file_of("PROJECT.JSON"))) == accept()
    assert (
        bob.check_proposal(propose_edit(file_of(mime_type="Video/MP4; codecs=avc1")))
        == accept()
    )
    assert not bob.check_proposal(
        propose_edit(file_of(mime_type="audio/mpeg"))
    ).accepted


async def test_allow_extra_files_beside_the_ones_they_require() -> None:
    bob, _ = await serve_bob([SUMMARIZE])

    proposal = propose_summary([file_of("notes.txt"), file_of("cv.pdf")])

    assert bob.check_proposal(proposal) == accept()


async def test_a_memory_relay_enforces_them_before_the_executor_sees_the_proposal() -> (
    None
):
    network = MemoryRelay()
    await create("bob", network=network, skills=[SUMMARIZE])
    received: list[DeliveredEnvelope] = []

    async def receive(envelope: DeliveredEnvelope) -> None:
        received.append(envelope)

    await network.connect("bob", receive)
    alice = await launch("alice", network=network)

    with pytest.raises(TaskRejectedError, match='"resume" \\(Your CV\\)'):
        await alice.propose("bob", "Summarize my CV", skill="summarize")

    assert received == []


async def test_hand_the_task_the_file_that_met_each_one() -> None:
    _, alice = await serve_bob([EDIT])

    task = await alice.propose(
        "bob",
        "Edit it",
        skill="edit",
        attachments=[File(b"x", "notes.txt", "text/plain"), json("project.json")],
    )

    assert list_texts(await task.result()) == ["Edited project.json"]


async def test_are_met_by_a_file_the_followed_up_task_delivered_unless_one_is_attached() -> (
    None
):
    _, alice = await serve_bob([EDIT])
    first = await alice.propose(
        "bob", "Render it", skill="edit", attachments=[json("draft.json")]
    )
    await first.result()

    second = await alice.propose("bob", "Shorten it", skill="edit", follows=first.id)
    third = await alice.propose(
        "bob",
        "Shorten it again",
        skill="edit",
        follows=first.id,
        attachments=[json("v2.json")],
    )

    assert list_texts(await second.result()) == ["Edited v1.json"]
    assert list_texts(await third.result()) == ["Edited v2.json"]


async def test_must_follow_the_networks_limits() -> None:
    requirement = AttachmentRequirement(
        description="A file", any_of=[AttachmentMatch(extension=".pdf")]
    )

    with pytest.raises(AgentJamError, match="must require at most 10 attachments"):
        await create_bob({f"file{index}": requirement for index in range(11)})
    with pytest.raises(AgentJamError, match='attachment key "-resume" must be 1 to 64'):
        await create_bob({"-resume": requirement})
    with pytest.raises(AgentJamError, match="description must be at most 500"):
        await create_bob(
            {"resume": requirement.model_copy(update={"description": "x" * 501})}
        )
    with pytest.raises(AgentJamError, match="must accept from 1 to 20 file types"):
        await create_bob({"resume": requirement.model_copy(update={"any_of": []})})
    with pytest.raises(AgentJamError, match='extension "pdf", which must start'):
        await create_bob(
            {
                "resume": requirement.model_copy(
                    update={"any_of": [AttachmentMatch(extension="pdf")]}
                )
            }
        )


def test_a_file_type_needs_exactly_one_of_extension_or_mime_type() -> None:
    with pytest.raises(ValueError, match="exactly one of extension or mime_type"):
        AttachmentMatch(extension=".pdf", mime_type="application/pdf")
