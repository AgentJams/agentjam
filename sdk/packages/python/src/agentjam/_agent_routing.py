import asyncio
import contextlib
from collections.abc import Awaitable, Callable
from typing import assert_never

from agentjam._agent_access import AccessBroker
from agentjam._agent_delegations import Delegations
from agentjam._agent_executions import Executions
from agentjam._agent_options import ForwardSettings
from agentjam._agent_support import construct_trigger_schedule
from agentjam._connections import ConnectionGrant, ConnectionHolder, ConnectionReady
from agentjam._errors import AgentNotFoundError, ReassignedError, TriggerFailedError
from agentjam._protocol import (
    AcceptEnvelope,
    ActionsEnvelope,
    ArtifactEnvelope,
    BudgetEnvelope,
    CancelEnvelope,
    CollectDraft,
    CommitEnvelope,
    CompleteEnvelope,
    ConnectionReadyEnvelope,
    ConnectionRecheckEnvelope,
    ConnectionRelinkEnvelope,
    ConnectionRequiredEnvelope,
    ConnectionRevokedEnvelope,
    ConnectionStoredEnvelope,
    DeliveredEnvelope,
    DisconnectEnvelope,
    ErrorEnvelope,
    FailEnvelope,
    FollowUpEnvelope,
    MessageEnvelope,
    ProposeEnvelope,
    RecurEnvelope,
    RejectEnvelope,
    ReplyEnvelope,
    RequireEnvelope,
    ScheduleEndEnvelope,
    ScheduleHandoverEnvelope,
    ScheduleStartEnvelope,
    TaskEnvelope,
    TriggerFailedEnvelope,
    TriggerStoppedDraft,
    UpdateEnvelope,
)
from agentjam._relay.base import Draft
from agentjam._requests import Requester
from agentjam._tasks.outgoing import TaskHandle
from agentjam._tasks.triggers import TriggerRunner
from agentjam._tasks.updates import ProgressForwarder, to_update_event
from agentjam._utils import create_id, spawn
from agentjam._vaults.remote import Revocation
from agentjam._vaults.vault import LOST_GRANT


class EnvelopeRouter:
    """Hands each envelope the relay delivers to the part of the agent it concerns."""

    def __init__(
        self,
        name: str,
        *,
        post: Callable[[Draft], Awaitable[None]],
        requests: Requester,
        delegations: Delegations,
        executions: Executions,
        triggers: TriggerRunner,
        access: AccessBroker,
        forward: ForwardSettings,
        on_error: Callable[[Exception], None],
    ) -> None:
        self._name = name
        self._post = post
        self._requests = requests
        self._delegations = delegations
        self._executions = executions
        self._triggers = triggers
        self._access = access
        self._forward = forward
        self._on_error = on_error
        self._forwarders: dict[tuple[str, str], ProgressForwarder] = {}

    async def route(self, envelope: DeliveredEnvelope) -> None:
        match envelope:
            case MessageEnvelope():
                await self._executions.reply(envelope)

            case ReplyEnvelope():
                self._requests.settle(envelope)

            case ErrorEnvelope() | RejectEnvelope():
                if not self._requests.settle(envelope):
                    self._delegations.refuse(envelope)

            case AcceptEnvelope() | RequireEnvelope():
                if not self._requests.settle(envelope):
                    await self._delegations.restart(envelope)

            case ProposeEnvelope() if envelope.resumed:
                await self._executions.resume(envelope)

            case ProposeEnvelope():
                with contextlib.suppress(ReassignedError):
                    await self._executions.consider(envelope)

            case (
                UpdateEnvelope()
                | ArtifactEnvelope()
                | CommitEnvelope()
                | CompleteEnvelope()
                | FailEnvelope()
            ):
                await self._progress(envelope)

            case CancelEnvelope():
                task = self._executions.find(envelope.sender, envelope.task_id)
                if task is not None:
                    task.cancel(envelope.reason, envelope.code)

            case BudgetEnvelope():
                task = self._executions.find(envelope.sender, envelope.task_id)
                if task is not None:
                    task.set_held_cents(envelope.held_cents)

            case ActionsEnvelope():
                self._delegations.inherit(envelope)

            case DisconnectEnvelope():
                self._abandon(envelope.sender, envelope.abandoned)

            case ScheduleEndEnvelope():
                await self._close_schedule(envelope)

            case ScheduleStartEnvelope():
                self._triggers.activate(construct_trigger_schedule(envelope))

            case ScheduleHandoverEnvelope():
                await self._triggers.stop(
                    envelope.sender, envelope.schedule_id, "handover"
                )

            case TriggerFailedEnvelope():
                self._on_error(
                    TriggerFailedError(
                        envelope.sender,
                        envelope.schedule_id,
                        envelope.event_id,
                        envelope.error,
                    )
                )

            case RecurEnvelope() if envelope.sender != self._name:
                await self._executions.perform(envelope)

            case RecurEnvelope():
                self._delegations.notice(envelope.to, envelope)

            case FollowUpEnvelope():
                self._delegations.follow_up(envelope)

            case ConnectionReadyEnvelope():
                self._delegations.complete(envelope)

            case ConnectionRequiredEnvelope():
                self._delegations.require_access(envelope)

            case ConnectionStoredEnvelope():
                grant = ConnectionGrant(
                    requester=envelope.sender,
                    id=envelope.proposal_id,
                    principal=envelope.principal,
                )

                await self._access.announce(
                    ConnectionReady(provider=envelope.provider, grant=grant)
                )

            case ConnectionRelinkEnvelope():
                await self._access.relink(envelope)

            case ConnectionRecheckEnvelope():
                await self._access.recheck(envelope)

            case ConnectionRevokedEnvelope():
                self._hear_revocation(envelope)

            case _:
                assert_never(envelope)

    async def stop_schedule(self, requester: str, schedule_id: str) -> None:
        """Stops the ended schedule's trigger, telling the relay so its connections close, then releases them."""
        try:
            if await self._triggers.stop(requester, schedule_id, "ended"):
                await self._post(
                    TriggerStoppedDraft(
                        id=create_id(), to=requester, schedule_id=schedule_id
                    )
                )
        finally:
            holder = ConnectionHolder(requester=requester, id=schedule_id)
            self._access.release(holder, self._access.list_sources())

    async def _progress(self, envelope: TaskEnvelope) -> None:
        task = await self._delegations.progress(envelope)
        if not isinstance(envelope, UpdateEnvelope) or not self._forward.updates:
            return

        if task is not None and (forwarder := self._find_forwarder(task)) is not None:
            await forwarder.forward(to_update_event(envelope))

    def _find_forwarder(self, task: TaskHandle) -> ProgressForwarder | None:
        """Finds the forwarder passing the delegated task's updates up, starting one the first time it's asked."""
        id = (task.to, task.id)
        if (existing := self._forwarders.get(id)) is not None:
            return existing

        if (above := self._executions.find_above(task)) is None:
            return None

        forwarder = self._forwarders[id] = ProgressForwarder(above, task)
        spawn(self._settle_forwarded(id, forwarder))

        return forwarder

    async def _settle_forwarded(
        self, id: tuple[str, str], forwarder: ProgressForwarder
    ) -> None:
        try:
            await forwarder.settle()
        except Exception as error:
            self._on_error(error)
        finally:
            del self._forwarders[id]

    def _abandon(self, peer: str, abandoned: list[str] | None) -> None:
        ids = None if abandoned is None else set(abandoned)
        self._requests.fail_to(peer, AgentNotFoundError(peer), ids)
        self._delegations.abandon(peer, ids)
        self._executions.abandon(peer, ids)

    async def _close_schedule(self, envelope: ScheduleEndEnvelope) -> None:
        self._delegations.close_schedule(envelope)
        collect = CollectDraft(
            id=create_id(), to=envelope.sender, schedule_id=envelope.schedule_id
        )

        await asyncio.gather(
            self.stop_schedule(envelope.sender, envelope.schedule_id),
            self._post(collect),
        )

    def _hear_revocation(self, envelope: ConnectionRevokedEnvelope) -> None:
        """Tells the connection's watchers about a grant the network revoked, which only its notice lists the holders of.

        The relay ends the work that held it, so long-lived listeners, such as a mailbox, are all that's left to close.
        """
        if envelope.holders is None:
            return

        revocation = Revocation(
            principal=envelope.principal,
            reason=envelope.reason if envelope.reason is not None else LOST_GRANT,
            holders=envelope.holders,
        )
        self._access.receive_revocation(envelope.provider, revocation)
