import asyncio
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass

import httpx

from agentjam import AgentCard, MemoryRelay, SecretStub, SessionEvents, SessionOptions
from agentjam._files import File
from agentjam._protocol import (
    CancelEnvelope,
    ConnectionRelinkEnvelope,
    ConnectionRevokedEnvelope,
    DeliveredEnvelope,
    FailEnvelope,
    MessageEnvelope,
    ProposeEnvelope,
    ScheduleEndCode,
    ScheduleEndEnvelope,
    ScheduleHandoverEnvelope,
    ScheduleStartEnvelope,
    TaskEndCode,
    TaskRecapRef,
    TaskRef,
    parse_envelope,
)
from agentjam._relay.base import Connection, Draft, Receiver, SecretGrant
from agentjam._relay.credentials import RemoteCredentials
from agentjam._relay.grant_book import RevocationNotice
from agentjam._relay.grants import OAuthChannel
from agentjam._relay.memory import MemoryConnection, MemoryCredentials
from agentjam._relay.sessions import Member
from agentjam._signals import Signal
from agentjam._subscriptions import construct_subscription_id
from agentjam._types import AgentQuery, HistoryPage, HistoryQuery
from agentjam._utils import create_id, spawn
from tests.gateway import FakeGateway

Recall = Callable[[TaskRef], Awaitable[TaskRecapRef]]

History = Callable[[TaskRef, HistoryQuery], Awaitable[HistoryPage]]


@dataclass(frozen=True)
class TaskParties:
    """A task by its requester, id and executor."""

    requester: str
    task_id: str
    executor: str


@dataclass(frozen=True)
class ScheduleRef:
    """A schedule by its requester, executor and id."""

    requester: str
    executor: str
    schedule_id: str


@dataclass(frozen=True)
class RelinkRequest:
    """A human's request for a fresh link to connect `provider` again for a schedule paused on it."""

    requester: str
    schedule_id: str
    principal: str
    provider: str


@dataclass(frozen=True)
class Refusal:
    type: str
    error: Exception


@dataclass(frozen=True, eq=False)
class Session:
    name: str
    receive: Receiver


def construct_key(requester: str, id: str) -> str:
    return f"{requester}/{id}"


async def hand_envelope(session: Session, envelope: DeliveredEnvelope) -> None:
    await session.receive(envelope)


class ScriptedRelay(MemoryRelay):
    """A `MemoryRelay` whose tests script what the network does beyond routing.

    Tests script the requests it refuses, the recaps and history it keeps, and the envelopes it sends on its own
    account. Every envelope agents send is kept in `sent`.
    """

    def __init__(self, *, secrets: Mapping[str, SecretStub] | None = None) -> None:
        super().__init__(secrets=secrets)
        self.sent: list[Draft] = []
        self.recall: Recall | None = None
        """Answers `recall()` on every connection, which has none until it's set."""
        self.history: History | None = None
        """Answers `history()` on every connection, which has none until it's set."""
        self.grant_vault: FakeGateway | None = None
        """Holds the OAuth grants of every connection's agent behind the network's grant routes, in place of the relay's own while it's set."""
        self._connected: list[Session] = []
        self._proposals: dict[str, ProposeEnvelope] = {}
        self._refusals: list[Refusal] = []
        self._request_refusals: list[Exception] = []
        self._recaps: list[TaskRecapRef] = []
        self._is_withholding_start = False

    def refuse_next(self, type: str, error: Exception) -> None:
        """Refuses the next envelope of `type` any agent sends, raising `error` from its send."""
        self._refusals.append(Refusal(type, error))

    def refuse_next_request(self, error: Exception) -> None:
        """Refuses the next request any task sends through a secret connection, raising `error`."""
        self._request_refusals.append(error)

    def recap_next(self, recap: TaskRecapRef) -> None:
        """Attaches `recap` to the next proposal that follows up on a task, or the next message about one."""
        self._recaps.append(recap)

    def end_task(self, parties: TaskParties, code: TaskEndCode, error: str) -> None:
        """Ends a task on the relay's own account, failing it for its requester and canceling it for its executor."""
        failure = FailEnvelope(
            id=create_id(),
            sender=parties.executor,
            to=parties.requester,
            task_id=parties.task_id,
            error=error,
            code=code,
        )
        cancel = CancelEnvelope(
            id=create_id(),
            sender=parties.requester,
            to=parties.executor,
            task_id=parties.task_id,
            reason=error,
            code=code,
        )

        self._deliver_to(failure, parties.requester)
        self._deliver_to(cancel, parties.executor)

    def end_schedule(
        self, schedule: ScheduleRef, code: ScheduleEndCode, reason: str
    ) -> None:
        """Ends a schedule on the relay's own account, telling both its parties."""
        for sender, to in (
            (schedule.executor, schedule.requester),
            (schedule.requester, schedule.executor),
        ):
            ending = ScheduleEndEnvelope(
                id=create_id(),
                sender=sender,
                to=to,
                schedule_id=schedule.schedule_id,
                code=code,
                reason=reason,
            )
            self._deliver_to(ending, to)

    def withhold_next_start(self) -> None:
        """Keeps the executor from hearing that the next schedule the relay starts, such as a subscription, started."""
        self._is_withholding_start = True

    def refuse_subscription(self, parties: TaskParties) -> None:
        """Tells the executor that the network couldn't start the subscription that the completed task started."""
        schedule_id = construct_subscription_id(parties.task_id)
        ending = ScheduleEndEnvelope(
            id=f"{schedule_id}:end",
            sender=parties.requester,
            to=parties.executor,
            schedule_id=schedule_id,
            reason="The network couldn't start the subscription",
            code="subscription_refused",
        )

        self._deliver_to(ending, parties.executor)

    def hand_over_watch(
        self, requester: str, schedule_id: str, *, from_: int | None = None, to: int
    ) -> None:
        """Starts a trigger schedule's watch on the executor's live session at index `to`.

        The session at `from_`, when set, hears that the watch was handed over.
        """
        proposal = self._proposals.get(construct_key(requester, schedule_id))
        if proposal is None or proposal.trigger is None or proposal.skill is None:
            raise AssertionError(
                f'No trigger schedule "{schedule_id}" from {requester}'
            )

        executor = proposal.to
        if from_ is not None:
            handover = ScheduleHandoverEnvelope(
                id=create_id(), sender=requester, to=executor, schedule_id=schedule_id
            )
            self._push(self._get_session(executor, from_), handover)

        start = ScheduleStartEnvelope(
            id=create_id(),
            sender=requester,
            to=executor,
            schedule_id=schedule_id,
            principal=f"guest:{requester}",
            text=proposal.text,
            skill=proposal.skill,
            trigger=proposal.trigger.name,
            config=proposal.trigger.config,
            input=proposal.input,
        )
        self._push(self._get_session(executor, to), start)

    def notice_revocation(self, agent: str, notice: RevocationNotice) -> None:
        """Tells every live session of `agent` that a grant it used was revoked, on the network's own account."""
        for session in self._connected:
            if session.name != agent:
                continue

            revoked = ConnectionRevokedEnvelope(
                id=create_id(),
                sender=agent,
                to=agent,
                provider=notice.provider,
                principal=notice.principal,
                reason=notice.reason,
                holders=notice.holders,
            )

            self._push(session, revoked)

    def notice_relink(self, executor: str, request: RelinkRequest) -> None:
        """Tells `executor` that the human behind the requester asked for a fresh link to connect again for a paused schedule."""
        self._deliver_to(
            ConnectionRelinkEnvelope(
                id=create_id(),
                sender=request.requester,
                to=executor,
                proposal_id=request.schedule_id,
                principal=request.principal,
                provider=request.provider,
            ),
            executor,
        )

    async def connect(
        self,
        name: str,
        receive: Receiver,
        events: SessionEvents | None = None,
        options: SessionOptions | None = None,
    ) -> Connection:
        connection = await super().connect(name, receive, events, options)
        assert isinstance(connection, MemoryConnection)
        session = Session(name, receive)
        self._connected.append(session)

        return ScriptedConnection(self, connection, session)

    async def _send_draft(self, connection: Connection, draft: Draft) -> None:
        sent = draft.model_copy(update={"sender": connection.name})
        self.sent.append(sent)
        if isinstance(sent, ProposeEnvelope):
            self._proposals[construct_key(sent.sender, sent.id)] = sent

        refused = next(
            (refusal for refusal in self._refusals if refusal.type == draft.type), None
        )
        if refused is not None:
            self._refusals.remove(refused)
            raise refused.error

        await connection.send(self._recap(draft))

    def _deliver_to(self, envelope: DeliveredEnvelope, name: str) -> Member | None:
        if isinstance(envelope, ScheduleStartEnvelope) and self._is_withholding_start:
            self._is_withholding_start = False

            return None

        return super()._deliver_to(envelope, name)

    def _recap(self, draft: Draft) -> Draft:
        is_follow_up = isinstance(draft, ProposeEnvelope) and draft.follows is not None
        is_about_task = isinstance(draft, MessageEnvelope) and draft.task_id is not None
        if not (is_follow_up or is_about_task) or not self._recaps:
            return draft

        recap = self._recaps.pop(0)

        return draft.model_copy(update={"previous" if is_follow_up else "task": recap})

    def _raise_request_refusal(self) -> None:
        if self._request_refusals:
            raise self._request_refusals.pop(0)

    def _forget_session(self, session: Session) -> None:
        if session in self._connected:
            self._connected.remove(session)

    def _get_session(self, name: str, index: int) -> Session:
        sessions = [session for session in self._connected if session.name == name]
        if index >= len(sessions):
            raise AssertionError(f"{name} has no live session {index}")

        return sessions[index]

    def _push(self, session: Session, envelope: DeliveredEnvelope) -> None:
        wire = envelope.to_wire()
        asyncio.get_running_loop().call_soon(
            lambda: spawn(hand_envelope(session, parse_envelope(wire)))
        )


class ScriptedCredentials:
    """The credential channel of a `ScriptedRelay`, which refuses the requests its tests script."""

    def __init__(
        self, relay: ScriptedRelay, channel: MemoryCredentials, name: str
    ) -> None:
        self._relay = relay
        self._channel = channel
        self._name = name

    @property
    def oauth(self) -> OAuthChannel:
        gateway = self._relay.grant_vault
        if gateway is None:
            return self._channel.oauth

        credentials = RemoteCredentials(
            api_url=gateway.url,
            proxy_url=gateway.proxy_url,
            api_key="agent-key",
            name=self._name,
        )

        return credentials.oauth

    async def authorize(self, grant: SecretGrant) -> str | None:
        return await self._channel.authorize(grant)

    async def release(self, grant: SecretGrant) -> None:
        await self._channel.release(grant)

    async def config(self, grant: SecretGrant) -> dict[str, str]:
        return await self._channel.config(grant)

    async def fetch(self, grant: SecretGrant, request: httpx.Request) -> httpx.Response:
        self._relay._raise_request_refusal()

        return await self._channel.fetch(grant, request)


class ScriptedConnection:
    """One session of an agent on a `ScriptedRelay`, which also recalls tasks and lists history as its tests script."""

    def __init__(
        self, relay: ScriptedRelay, connection: MemoryConnection, session: Session
    ) -> None:
        self._relay = relay
        self._connection = connection
        self._session = session
        self._credentials = ScriptedCredentials(
            relay, connection.credentials, connection.name
        )

    @property
    def name(self) -> str:
        return self._connection.name

    @property
    def card(self) -> AgentCard:
        return self._connection.card

    @property
    def claim_url(self) -> str | None:
        return None

    @property
    def payouts_url(self) -> str | None:
        return None

    @property
    def credentials(self) -> ScriptedCredentials:
        return self._credentials

    async def send(self, envelope: Draft) -> None:
        await self._relay._send_draft(self._connection, envelope)

    async def find(self, query: AgentQuery) -> list[AgentCard]:
        return await self._connection.find(query)

    async def upload(self, file: File, signal: Signal | None = None) -> str:
        return await self._connection.upload(file, signal)

    async def recall(self, task: TaskRef) -> TaskRecapRef:
        if self._relay.recall is None:
            raise AssertionError("No recall was scripted for this relay")

        return await self._relay.recall(task)

    async def history(self, anchor: TaskRef, query: HistoryQuery) -> HistoryPage:
        if self._relay.history is None:
            raise AssertionError("No history was scripted for this relay")

        return await self._relay.history(anchor, query)

    async def close(self) -> None:
        self._relay._forget_session(self._session)
        await self._connection.close()
