import asyncio
from typing import Unpack
from unittest.mock import AsyncMock

import pytest

from agentjam import (
    Agent,
    AgentJamError,
    ConnectOptions,
    Fit,
    MemoryRelay,
    OutgoingTask,
    Proposal,
    ProposalScreen,
    ScreenRequest,
    Skill,
    SkillContext,
    TaskRejectedError,
    Verdict,
    accept,
    reject,
    screen_proposal,
)
from agentjam._protocol import AcceptEnvelope, ProposeEnvelope
from agentjam._types import TextArtifact
from tests.helpers import ManualRelay, launch

full = Fit(fit="full", reason="I translate text", missing=[])

partial = Fit(
    fit="partial",
    reason="I translate text but don't make videos.",
    missing=["a narrated video"],
)

none = Fit(fit="none", reason="I only translate text.", missing=["a tax return"])

skills = [Skill(name="translate", description="Translate text into French")]

OFFER = ProposeEnvelope(id="p", sender="alice", to="translator", text="File my taxes")


def judging(reply: str | Fit) -> AsyncMock:
    return AsyncMock(return_value=reply)


async def read_texts(task: OutgoingTask) -> list[str]:
    return [
        artifact.text
        for artifact in await task.result()
        if isinstance(artifact, TextArtifact)
    ]


def read_prompt(judge: AsyncMock) -> str:
    request: ScreenRequest = judge.call_args.args[0]

    return request.prompt


async def serve_screened(
    judge: AsyncMock, **options: Unpack[ConnectOptions]
) -> tuple[Agent, Agent]:
    """Connects a "translator" screening with `judge` and an "alice" agent to propose to it."""
    network = MemoryRelay()
    translator = await launch(
        "translator",
        network=network,
        **(
            ConnectOptions(
                skills=skills,
                on_task=lambda task, agent: "Bonjour",
                screen=ProposalScreen(judge=judge),
            )
            | options
        ),
    )

    alice = await launch("alice", network=network)

    return translator, alice


async def launch_translator(relay: ManualRelay, judge: AsyncMock) -> None:
    await launch(
        "translator",
        network=relay,
        skills=skills,
        on_task=lambda task, agent: "Bonjour",
        screen=ProposalScreen(judge=judge),
    )


async def propose_and_get_reason(alice: Agent, text: str) -> str:
    with pytest.raises(TaskRejectedError) as raised:
        await alice.propose("translator", text)

    return raised.value.reason


async def test_accepts_a_proposal_its_judge_finds_a_full_fit_for() -> None:
    judge = judging(full)
    _, alice = await serve_screened(judge)

    task = await alice.propose("translator", "Translate hello", skill="translate")

    assert await read_texts(task) == ["Bonjour"]
    judge.assert_awaited_once()
    assert "Translate hello" in read_prompt(judge)


async def test_rejects_a_proposal_its_judge_finds_no_fit_for_with_the_judges_reason() -> (
    None
):
    _, alice = await serve_screened(judging(none))

    assert await propose_and_get_reason(alice, "File my taxes") == (
        "I only translate text."
    )


async def test_rejects_a_partial_fit_by_default_naming_whats_missing() -> None:
    _, alice = await serve_screened(judging(partial))

    assert await propose_and_get_reason(alice, "Translate and narrate a video") == (
        "Can't do: a narrated video. I translate text but don't make videos."
    )


async def test_rejects_a_partial_fit_with_only_the_reason_when_nothing_is_listed_missing() -> (
    None
):
    unlisted = Fit(fit="partial", reason=partial.reason, missing=[])
    _, alice = await serve_screened(judging(unlisted))

    assert await propose_and_get_reason(alice, "Translate and narrate a video") == (
        partial.reason
    )


async def test_accepts_a_partial_fit_when_partial_is_accept() -> None:
    judge = judging(partial)
    _, alice = await serve_screened(
        judge, screen=ProposalScreen(judge=judge, partial="accept")
    )

    task = await alice.propose("translator", "Translate and narrate")

    assert await read_texts(task) == ["Bonjour"]


async def test_reads_a_text_reply_such_as_json_inside_a_code_fence() -> None:
    reply = (
        '```json\n{"fit":"none","reason":"I only translate text.","missing":[]}\n```'
    )
    _, alice = await serve_screened(judging(f"Here you go:\n{reply}"))

    assert await propose_and_get_reason(alice, "File my taxes") == none.reason


async def test_accepts_and_reports_a_reply_that_isnt_a_fit_by_default() -> None:
    errors: list[Exception] = []
    _, alice = await serve_screened(
        judging("I'd rather not say"), on_error=errors.append
    )

    task = await alice.propose("translator", "Translate hello")

    assert await read_texts(task) == ["Bonjour"]
    assert isinstance(errors[0], AgentJamError)
    assert "translator couldn't screen a proposal from alice" in str(errors[0])


async def test_rejects_a_proposal_the_judge_failed_on_when_on_failure_is_reject() -> (
    None
):
    judge = AsyncMock(side_effect=RuntimeError("Rate limited"))
    _, alice = await serve_screened(
        judge,
        screen=ProposalScreen(judge=judge, on_failure="reject"),
        on_error=lambda error: None,
    )

    assert await propose_and_get_reason(alice, "Translate hello") == (
        "translator couldn't screen this proposal"
    )


async def test_stops_waiting_for_a_judge_after_its_timeout_and_cancels_it() -> None:
    cancellations: list[asyncio.CancelledError] = []
    errors: list[Exception] = []

    async def stall(request: ScreenRequest) -> Fit:
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError as cancellation:
            cancellations.append(cancellation)
            raise

        return full

    judge = AsyncMock(side_effect=stall)
    _, alice = await serve_screened(
        judge,
        screen=ProposalScreen(judge=judge, timeout=0.02),
        on_error=errors.append,
    )

    task = await alice.propose("translator", "Translate hello")

    assert await read_texts(task) == ["Bonjour"]
    assert len(cancellations) == 1
    assert "took over 0.02s" in str(errors[0])


async def test_reports_a_judges_own_timeout_as_its_failure_rather_than_the_screens() -> (
    None
):
    errors: list[Exception] = []
    judge = AsyncMock(side_effect=TimeoutError("The model timed out"))
    _, alice = await serve_screened(judge, on_error=errors.append)

    task = await alice.propose("translator", "Translate hello")

    assert await read_texts(task) == ["Bonjour"]
    assert "The model timed out" in str(errors[0])
    assert "took over" not in str(errors[0])


async def test_doesnt_judge_proposals_the_default_checks_reject() -> None:
    judge = judging(full)
    _, alice = await serve_screened(judge)

    with pytest.raises(TaskRejectedError, match='"translator" has no "math" skill'):
        await alice.propose("translator", "Hi", skill="math")

    judge.assert_not_awaited()


async def test_judges_only_proposals_on_proposal_accepts() -> None:
    judge = judging(none)
    _, alice = await serve_screened(
        judge,
        on_proposal=lambda proposal, agent: (
            reject("No spam") if "spam" in proposal.text else accept()
        ),
    )

    assert await propose_and_get_reason(alice, "spam") == "No spam"
    judge.assert_not_awaited()

    assert await propose_and_get_reason(alice, "taxes") == none.reason
    judge.assert_awaited_once()


async def test_doesnt_judge_the_agents_own_proposals() -> None:
    judge = judging(none)
    translator, _ = await serve_screened(judge)

    task = await translator.propose("translator", "Translate hello")

    assert await read_texts(task) == ["Bonjour"]
    judge.assert_not_awaited()


async def test_doesnt_judge_a_preparation() -> None:
    relay = ManualRelay()
    judge = judging(none)
    await launch_translator(relay, judge)

    await relay.deliver(
        OFFER.model_copy(
            update={"text": "Prepare", "skill": "translate", "prepare": True}
        )
    )

    assert isinstance(accepted := relay.sent[0], AcceptEnvelope)
    assert accepted.reply_to == "p"
    judge.assert_not_awaited()


async def test_judges_a_repeated_proposal_only_once() -> None:
    relay = ManualRelay()
    judge = judging(none)
    await launch_translator(relay, judge)

    await relay.deliver(OFFER)
    await relay.deliver(OFFER)

    assert [envelope.type for envelope in relay.sent] == ["task.reject", "task.reject"]
    judge.assert_awaited_once()


async def test_screens_inline_from_on_proposal_through_screen_proposal() -> None:
    network = MemoryRelay()
    judge = judging(none)

    async def screen(proposal: Proposal, context: SkillContext) -> Verdict:
        return await screen_proposal(
            proposal, context.agent, ProposalScreen(judge=judge)
        )

    await launch(
        "translator",
        network=network,
        on_proposal=screen,
        on_task=lambda task, agent: "Bonjour",
    )

    alice = await launch("alice", network=network)

    assert await propose_and_get_reason(alice, "taxes") == none.reason


async def test_passes_the_screens_instructions_to_the_judge() -> None:
    judge = judging(full)
    _, alice = await serve_screened(
        judge,
        screen=ProposalScreen(
            judge=judge, instructions="Never translate legal documents"
        ),
    )

    await alice.propose("translator", "Translate hello")

    assert (
        '<operator_instructions>\n# Operator Instructions\n"Never translate legal documents"\n</operator_instructions>'
        in read_prompt(judge)
    )
