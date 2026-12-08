import asyncio
from dataclasses import dataclass
from unittest.mock import ANY

import pytest

from agentjam import (
    Agent,
    AgentJamError,
    IncomingTask,
    MessageReply,
    OutgoingTask,
    TaskFailedError,
)
from agentjam._protocol import (
    AcceptEnvelope,
    CompleteEnvelope,
    DisconnectEnvelope,
    ProposeEnvelope,
)
from agentjam._utils import create_id
from tests.helpers import (
    ManualRelay,
    deliver_soon,
    flush,
    forever,
    launch,
    wait_until,
)


@dataclass
class BusyAlice:
    relay: ManualRelay
    errors: list[Exception]
    outgoing: OutgoingTask
    incoming: IncomingTask
    reply: "asyncio.Task[MessageReply]"


async def start_busy_alice() -> BusyAlice:
    """Connects "alice" with a task she delegated to "bob", a task "carol" gave her, and a message awaiting bob's reply."""
    relay = ManualRelay()
    errors: list[Exception] = []
    started: asyncio.Future[IncomingTask] = asyncio.get_running_loop().create_future()

    async def hold(task: IncomingTask, agent: Agent) -> None:
        started.set_result(task)
        await forever()

    alice = await launch("alice", network=relay, on_error=errors.append, on_task=hold)

    proposal = asyncio.create_task(alice.propose("bob", "Report"))
    await wait_until(lambda: len(relay.sent) == 1)
    await relay.deliver(
        AcceptEnvelope(
            id=create_id(), sender="bob", to="alice", reply_to=relay.sent[0].id
        )
    )

    outgoing = await proposal
    deliver_soon(
        relay,
        ProposeEnvelope(id="carol-task", sender="carol", to="alice", text="Translate"),
    )

    incoming = await started
    reply = asyncio.create_task(alice.send("bob", "Still there?"))
    await wait_until(lambda: relay.sent[-1].type == "message")

    return BusyAlice(relay, errors, outgoing, incoming, reply)


def construct_disconnect(
    sender: str, abandoned: list[str] | None = None
) -> DisconnectEnvelope:
    return DisconnectEnvelope(
        id=create_id(), sender=sender, to="alice", abandoned=abandoned
    )


async def test_fails_the_work_it_ran_but_reattaches_delegated_tasks_when_the_session_is_replaced() -> (
    None
):
    busy = await start_busy_alice()
    before = len(busy.relay.sent)

    busy.relay.replace_session()

    with pytest.raises(AgentJamError, match="session"):
        await busy.reply

    assert busy.incoming.cancellation is not None
    assert any(isinstance(error, AgentJamError) for error in busy.errors)

    await wait_until(lambda: len(busy.relay.sent) > before)
    assert [draft.to_wire() for draft in busy.relay.sent[before:]] == [
        {"type": "task.reattach", "id": ANY, "to": "bob", "taskId": busy.outgoing.id}
    ]

    await busy.relay.deliver(
        CompleteEnvelope(
            id=create_id(), sender="bob", to="alice", task_id=busy.outgoing.id
        )
    )

    assert await busy.outgoing.result() == []


async def test_stops_following_delegated_tasks_once_its_connection_fails_for_good() -> (
    None
):
    busy = await start_busy_alice()
    error = AgentJamError("Another connection took over")

    busy.relay.lose_connection(error)

    with pytest.raises(AgentJamError) as replied:
        await busy.reply

    with pytest.raises(AgentJamError, match=r"took over\. The task keeps running"):
        await busy.outgoing.result()

    assert replied.value is error
    assert busy.incoming.cancellation is not None
    assert error in busy.errors


async def test_fails_only_the_work_a_departed_session_abandoned() -> None:
    busy = await start_busy_alice()

    await busy.relay.deliver(construct_disconnect("bob", [busy.outgoing.id]))

    with pytest.raises(TaskFailedError, match=r"^bob disconnected$"):
        await busy.outgoing.result()

    await flush()
    assert not busy.reply.done()

    message = next(
        draft for draft in reversed(busy.relay.sent) if draft.type == "message"
    )
    await busy.relay.deliver(construct_disconnect("bob", [message.id]))

    with pytest.raises(AgentJamError, match='No agent named "bob" is connected'):
        await busy.reply


async def test_keeps_a_task_its_requesters_other_sessions_still_hold() -> None:
    busy = await start_busy_alice()

    await busy.relay.deliver(construct_disconnect("carol", []))

    assert busy.incoming.cancellation is None

    await busy.relay.deliver(construct_disconnect("carol", ["carol-task"]))

    assert busy.incoming.cancellation is not None

    busy.reply.cancel()


async def test_abandons_all_work_with_a_peer_whose_disconnect_has_no_list() -> None:
    busy = await start_busy_alice()

    await busy.relay.deliver(construct_disconnect("bob"))

    with pytest.raises(AgentJamError, match='No agent named "bob" is connected'):
        await busy.reply

    with pytest.raises(TaskFailedError):
        await busy.outgoing.result()
