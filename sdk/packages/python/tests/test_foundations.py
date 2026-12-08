import asyncio
import builtins
from collections.abc import AsyncIterator
from pathlib import Path

import pytest

from agentjam._content import peek_stream
from agentjam._errors import (
    AgentJamError,
    PaymentRequiredError,
    TaskCanceledError,
    TimeoutError,
)
from agentjam._files import File, file_at
from agentjam._protocol import MessageEnvelope, ProposeEnvelope, parse_envelope
from agentjam._signals import Signal, guard


def test_envelopes_round_trip_under_wire_names() -> None:
    wire = {
        "type": "message",
        "id": "m1",
        "from": "alice",
        "to": "bob",
        "conversationId": "c1",
        "text": "hi",
        "history": [],
    }

    envelope = parse_envelope(wire)

    assert isinstance(envelope, MessageEnvelope)
    assert envelope.sender == "alice"
    assert envelope.conversation_id == "c1"
    assert envelope.to_wire() == {k: v for k, v in wire.items() if k != "history"}


def test_drafts_leave_out_unstamped_fields_and_keep_integers() -> None:
    draft = ProposeEnvelope(id="p1", to="bob", text="t", max_price_cents=3)

    assert draft.to_wire() == {
        "id": "p1",
        "to": "bob",
        "type": "task.propose",
        "text": "t",
        "maxPriceCents": 3,
    }


def test_sdk_timeout_is_also_a_builtin_timeout() -> None:
    assert isinstance(TimeoutError("late"), builtins.TimeoutError)


def test_claim_url_is_only_set_for_unclaimed_guests() -> None:
    assert PaymentRequiredError("unclaimed", setup_url="u").claim_url == "u"
    assert PaymentRequiredError("cap_reached", setup_url="u").claim_url is None


def test_files_from_paths_guess_their_type(tmp_path: Path) -> None:
    path = tmp_path / "notes.csv"
    path.write_text("a,b")

    file = File.from_path(path)

    assert (file.name, file.mime_type, file.size, file.text()) == (
        "notes.csv",
        "text/csv",
        3,
        "a,b",
    )


async def test_files_at_paths_read_a_range_at_a_time(tmp_path: Path) -> None:
    path = tmp_path / "notes.csv"
    path.write_text("a,b\n1,2")

    file = file_at(path, name="data.csv")

    assert (file.name, file.mime_type, file.size) == ("data.csv", "text/csv", 7)
    assert await file.read_range(2, 5) == b"b\n1"


async def test_files_at_paths_refuse_to_read_once_the_file_changes(
    tmp_path: Path,
) -> None:
    path = tmp_path / "notes.csv"
    path.write_text("a,b")
    file = file_at(path)

    path.write_text("a,b\n1,2")

    with pytest.raises(
        AgentJamError, match=r"File notes\.csv changed after it was opened"
    ):
        await file.read_range(0, 3)


async def test_peeked_streams_read_from_one_task_whoever_reads_them() -> None:
    readers: list[asyncio.Task[object] | None] = []

    async def pieces() -> AsyncIterator[str]:
        for piece in ["a", "b", "c"]:
            readers.append(asyncio.current_task())
            yield piece

    first, rest = await peek_stream(pieces())
    replayed = await asyncio.create_task(collect(rest))

    assert (first, replayed) == ("a", ["a", "b", "c"])
    assert len(set(readers)) == 1


async def collect(stream: AsyncIterator[str]) -> list[str]:
    return [piece async for piece in stream]


async def test_guard_raises_the_signal_reason_once_it_aborts() -> None:
    signal = Signal()
    reason = TaskCanceledError("stop")

    asyncio.get_running_loop().call_later(0.01, signal.abort, reason)

    with pytest.raises(TaskCanceledError) as raised:
        await guard(asyncio.sleep(10), signal)

    assert raised.value is reason


async def test_combined_signals_abort_with_the_first_reason() -> None:
    first, second = Signal(), Signal()
    combined = Signal.any([first, None, second])
    reason = TaskCanceledError("first")

    first.abort(reason)
    second.abort(TaskCanceledError("second"))

    assert combined.reason is reason
    assert await combined.wait() is reason
