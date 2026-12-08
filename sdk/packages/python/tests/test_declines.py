import logging
from unittest.mock import Mock

import pytest

from agentjam import (
    AgentDeclinedError,
    IncomingMessage,
    IncomingTask,
    Proposal,
    Skill,
    SkillContext,
    TaskEnding,
    TaskFailedError,
    TaskRejectedError,
    Verdict,
    accept,
)
from tests.helpers import serve, wait_until

EXPIRED = AgentDeclinedError("The offer expired")


def confirm_offer() -> None:
    raise EXPIRED


def consider_booking(proposal: Proposal, context: SkillContext) -> Verdict:
    confirm_offer()

    return accept()


def perform_booking(task: IncomingTask, context: SkillContext) -> str:
    confirm_offer()

    return "booked"


def answer(message: IncomingMessage, agent: object) -> str:
    confirm_offer()

    return "confirmed"


async def test_consider_raising_it_rejects_the_proposal() -> None:
    book = Skill(
        name="book",
        description="Books a flight",
        consider=consider_booking,
        perform=lambda task, context: "booked",
    )
    alice = await serve("agent", {"skills": [book]})

    with pytest.raises(TaskRejectedError) as raised:
        await alice.propose("agent", "Book it", skill="book")

    assert raised.value.reason == "The offer expired"


async def test_on_proposal_raising_it_rejects_the_proposal() -> None:
    alice = await serve(
        "agent",
        {"on_proposal": consider_booking, "on_task": lambda task, agent: "booked"},
    )

    with pytest.raises(TaskRejectedError) as raised:
        await alice.propose("agent", "Book it")

    assert raised.value.reason == "The offer expired"


async def test_perform_raising_it_fails_the_task_without_reaching_on_error(
    caplog: pytest.LogCaptureFixture,
) -> None:
    on_error = Mock()
    endings: list[TaskEnding] = []
    book = Skill(name="book", description="Books a flight", perform=perform_booking)
    alice = await serve(
        "agent",
        {
            "skills": [book],
            "on_error": on_error,
            "on_task_ended": lambda task, context, ending: endings.append(ending),
        },
    )

    with caplog.at_level(logging.DEBUG):
        task = await alice.propose("agent", "Book it", skill="book")

        with pytest.raises(TaskFailedError) as raised:
            await task.result()

        await wait_until(lambda: len(endings) == 1)

    assert str(raised.value) == "The offer expired"
    assert endings == [TaskEnding(status="failed", error=EXPIRED)]
    on_error.assert_not_called()
    assert "The offer expired" not in caplog.text


async def test_on_message_raising_it_replies_with_its_reason() -> None:
    alice = await serve("agent", {"on_message": answer})

    reply = await alice.send("agent", "Is the offer still open?")

    assert reply.text == "The offer expired"


async def test_it_is_an_ordinary_error_anywhere_else() -> None:
    errors: list[Exception] = []
    alice = await serve(
        "agent",
        {
            "on_task": lambda task, agent: "booked",
            "on_task_ended": lambda task, context, ending: confirm_offer(),
            "on_error": errors.append,
        },
    )

    task = await alice.propose("agent", "Book it")
    await task.result()

    await wait_until(lambda: errors == [EXPIRED])
