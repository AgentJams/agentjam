from dataclasses import dataclass
from typing import Literal, assert_never

from agentjam._errors import AgentJamError
from agentjam._protocol import (
    AcceptEnvelope,
    ActionsEnvelope,
    ArtifactEnvelope,
    BudgetEnvelope,
    CancelEnvelope,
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
    TriggerFailedEnvelope,
    UpdateEnvelope,
)
from agentjam._relay.base import Receiver
from agentjam._utils import encode_json

Side = Literal["requester", "executor"]


@dataclass(eq=False)
class Member:
    """One connection of an agent to a `MemoryRelay`, which compares by identity."""

    name: str
    instance_id: str | None
    messages: bool
    receive: Receiver


# Invariant: a binding is open while its message awaits a reply, its proposal a verdict, or its task or run an outcome,
# and a held one stays open once its executor's session leaves, until it's bound to another session.
@dataclass(eq=False)
class Binding:
    id: str
    kind: Literal["message", "task", "schedule", "run"]
    requester: Member
    executor: Member
    open: bool = True
    held: bool = False
    conversation: str | None = None

    def get_party(self, side: Side) -> Member:
        return self.executor if side == "executor" else self.requester

    def set_party(self, side: Side, member: Member) -> None:
        if side == "executor":
            self.executor = member
        else:
            self.requester = member


def request_key(requester: str, id: str) -> str:
    return f"{requester}/{id}"


def conversation_key(first: str, second: str, id: str) -> str:
    return encode_json([*sorted([first, second]), id])


def is_task(binding: Binding) -> bool:
    return binding.kind in ("task", "run")


def is_lenient(binding: Binding, side: Side) -> bool:
    return binding.kind == "schedule" or (binding.kind == "run" and side == "requester")


def is_kept(binding: Binding, side: Side) -> bool:
    return binding.kind == "task" and side == "requester"


def is_party(binding: Binding, bound: Member, sender: Member | None) -> bool:
    """Whether `sender` is the session on `bound`'s side of a task, or any session of that agent once the task ended."""
    if binding.open:
        return bound is sender

    return sender is not None and bound.name == sender.name


def find_side(binding: Binding, member: Member) -> Side | None:
    if binding.executor is member:
        return "executor"

    return "requester" if binding.requester is member else None


def flip_side(side: Side) -> Side:
    return "requester" if side == "executor" else "executor"


class SessionBook:
    """The live sessions of each agent on a `MemoryRelay`, and the session on each side of every piece of work.

    New work goes to the agent's first session that isn't draining, and each follow-up to the session bound to its
    work. Only schedules, the requester side of runs and the tasks rebound to another session move once theirs is
    gone, and tasks keep running once their requester's session is gone.
    """

    def __init__(self) -> None:
        self._sessions: dict[str, list[Member]] = {}
        self._bindings: dict[str, Binding] = {}
        self._turns: dict[str, Binding] = {}
        self._draining: set[Member] = set()

    def join(self, member: Member) -> None:
        live = self._list_sessions(member.name)
        if member.instance_id is not None and any(
            other.instance_id == member.instance_id for other in live
        ):
            raise AgentJamError(
                f'Instance "{member.instance_id}" of "{member.name}" is already connected'
            )

        self._sessions[member.name] = [*live, member]

    def leave(self, member: Member) -> dict[Member, list[str]]:
        """Removes a session, and returns the ids of the open work each peer session lost with it."""
        remaining = [
            other for other in self._list_sessions(member.name) if other is not member
        ]

        if remaining:
            self._sessions[member.name] = remaining
        else:
            self._sessions.pop(member.name, None)
        self._draining.discard(member)

        abandoned: dict[Member, list[str]] = {}
        for binding in self._bindings.values():
            if side := find_side(binding, member):
                self._release(binding, side, abandoned)

        return abandoned

    def drain(self, member: Member) -> None:
        """Stops sending a session new work, once it drains."""
        self._draining.add(member)

    def hold(self, requester: str, id: str) -> None:
        """Keeps a task open once its executor's session leaves, until `rebind()` gives it another."""
        if binding := self._bindings.get(request_key(requester, id)):
            binding.held = True

    def rebind(self, requester: str, id: str, side: Side, member: Member) -> None:
        """Binds one side of a piece of work to another session of the same agent."""
        binding = self._bindings.get(request_key(requester, id))
        if binding is None:
            return

        binding.set_party(side, member)
        binding.held = False

    def find_session(self, name: str) -> Member | None:
        """Returns the session of `name` that new work goes to, the first one that isn't draining."""
        return next(
            (
                member
                for member in self._list_sessions(name)
                if member not in self._draining
            ),
            None,
        )

    def list_sessions(self, name: str) -> list[Member]:
        return list(self._list_sessions(name))

    def is_connected(self, name: str) -> bool:
        return bool(self._list_sessions(name))

    def is_live(self, member: Member) -> bool:
        return any(session is member for session in self._list_sessions(member.name))

    def list_names(self) -> list[str]:
        return list(self._sessions)

    def find_recipient(
        self, envelope: DeliveredEnvelope, name: str, sender: Member | None = None
    ) -> Member | None:
        """Finds the session of `name` that `envelope` goes to: the one bound to its work, or the first one for new work.

        A task's requester stays bound once gone, so what its executor sends is dropped, and None is returned once
        the session bound to any other task side or message is gone.

        Raises:
            AgentJamError: If a message names an open task its sender's session isn't a party to, or an ended one its sender's agent isn't.
        """
        match envelope:
            case MessageEnvelope():
                return self._find_message_recipient(envelope, name, sender)

            case ProposeEnvelope():
                return self._follow(
                    envelope.sender, envelope.id, "executor", name, fallback=True
                )

            case (
                ReplyEnvelope()
                | ErrorEnvelope()
                | AcceptEnvelope()
                | RequireEnvelope()
                | RejectEnvelope()
            ):
                return self._follow(envelope.to, envelope.reply_to, "requester", name)

            case (
                UpdateEnvelope()
                | ArtifactEnvelope()
                | CommitEnvelope()
                | CompleteEnvelope()
                | FailEnvelope()
                | ActionsEnvelope()
            ):
                return self._follow(envelope.to, envelope.task_id, "requester", name)

            case CancelEnvelope() | BudgetEnvelope():
                return self._follow(envelope.sender, envelope.task_id, "executor", name)

            case RecurEnvelope():
                side: Side = "executor" if name == envelope.to else "requester"
                is_new = (
                    request_key(envelope.sender, envelope.task_id) not in self._bindings
                )
                bound = self._follow(envelope.sender, envelope.task_id, side, name)
                if bound is not None or not is_new:
                    return bound

                return self.find_session(name)

            case (
                ScheduleStartEnvelope()
                | ScheduleHandoverEnvelope()
                | TriggerFailedEnvelope()
            ):
                return self._follow(
                    envelope.sender, envelope.schedule_id, "executor", name
                )

            case FollowUpEnvelope():
                return self._follow(name, envelope.schedule_id, "requester", name)

            case ScheduleEndEnvelope():
                if request_key(name, envelope.schedule_id) in self._bindings:
                    return self._follow(name, envelope.schedule_id, "requester", name)

                return self._follow(
                    envelope.sender, envelope.schedule_id, "executor", name
                )

            case ConnectionReadyEnvelope() | ConnectionRequiredEnvelope():
                return self._follow(
                    envelope.to, envelope.proposal_id, "requester", name
                )

            case (
                ConnectionStoredEnvelope()
                | ConnectionRelinkEnvelope()
                | ConnectionRecheckEnvelope()
            ):
                return self._follow(
                    envelope.sender, envelope.proposal_id, "executor", name
                )

            case DisconnectEnvelope() | ConnectionRevokedEnvelope():
                return next(iter(self._list_sessions(name)), None)

            case _:
                assert_never(envelope)

    def track(
        self,
        envelope: DeliveredEnvelope,
        recipient: Member,
        sender: Member | None = None,
    ) -> None:
        """Binds the work `envelope` starts to the sessions on both sides, and closes the work it ends."""
        match envelope:
            case MessageEnvelope():
                if sender is None:
                    return

                conversation = conversation_key(
                    envelope.sender, envelope.to, envelope.conversation_id
                )
                self._bind(
                    envelope.sender,
                    Binding(
                        envelope.id,
                        "message",
                        sender,
                        recipient,
                        conversation=conversation,
                    ),
                )

            case ProposeEnvelope():
                if sender is None:
                    return

                is_scheduled = envelope.cron is not None or envelope.trigger is not None
                kind: Literal["schedule", "task"] = (
                    "schedule" if is_scheduled else "task"
                )
                self._bind(
                    envelope.sender, Binding(envelope.id, kind, sender, recipient)
                )

            case ReplyEnvelope():
                self._answer(envelope.to, envelope.reply_to)

            case ErrorEnvelope() | RejectEnvelope():
                self._end(envelope.to, envelope.reply_to)

            case AcceptEnvelope():
                self._accept(envelope.to, envelope.reply_to)

            case CompleteEnvelope() | FailEnvelope():
                self._end(envelope.to, envelope.task_id)

            case CancelEnvelope():
                self._end(envelope.sender, envelope.task_id)

            case RecurEnvelope():
                if recipient.name == envelope.to:
                    self._bind_run(envelope, recipient)

            case ScheduleEndEnvelope():
                is_requested = (
                    request_key(envelope.sender, envelope.schedule_id) in self._bindings
                )
                requester = envelope.sender if is_requested else envelope.to
                self._end(requester, envelope.schedule_id)

            case (
                RequireEnvelope()
                | UpdateEnvelope()
                | ArtifactEnvelope()
                | CommitEnvelope()
                | BudgetEnvelope()
                | ActionsEnvelope()
                | DisconnectEnvelope()
                | ScheduleStartEnvelope()
                | ScheduleHandoverEnvelope()
                | TriggerFailedEnvelope()
                | FollowUpEnvelope()
                | ConnectionReadyEnvelope()
                | ConnectionRequiredEnvelope()
                | ConnectionStoredEnvelope()
                | ConnectionRelinkEnvelope()
                | ConnectionRecheckEnvelope()
                | ConnectionRevokedEnvelope()
            ):
                return

            case _:
                assert_never(envelope)

    def bind_started(self, requester: str, task_id: str, schedule_id: str) -> None:
        """Binds a schedule the task `task_id` started to the sessions on both sides of that task."""
        task = self._bindings.get(request_key(requester, task_id))
        if task is None:
            return

        started = Binding(
            schedule_id, "schedule", task.requester, task.executor, open=False
        )
        self._bind(requester, started)

    def _list_sessions(self, name: str) -> list[Member]:
        return self._sessions.get(name, [])

    def _follow(
        self,
        requester: str,
        id: str,
        side: Side,
        name: str,
        *,
        fallback: bool = False,
    ) -> Member | None:
        binding = self._bindings.get(request_key(requester, id))
        if binding is None or binding.get_party(side).name != name:
            return self.find_session(name)

        bound = binding.get_party(side)
        if self.is_live(bound) or is_kept(binding, side):
            return bound

        if not fallback and not is_lenient(binding, side):
            return None

        heir = self.find_session(name)
        if heir is not None:
            binding.set_party(side, heir)

        return heir

    def _find_message_recipient(
        self, message: MessageEnvelope, name: str, sender: Member | None
    ) -> Member | None:
        if message.task_id is not None:
            return self._find_counterpart(message.sender, message.task_id, name, sender)

        turn = self._turns.get(
            conversation_key(message.sender, name, message.conversation_id)
        )
        parties = (turn.executor, turn.requester) if turn else ()
        latest = next(
            (
                member
                for member in parties
                if member.name == name and self.is_live(member)
            ),
            None,
        )

        return latest or self.find_session(name)

    def _find_counterpart(
        self, sender_name: str, task_id: str, name: str, sender: Member | None
    ) -> Member | None:
        requested = self._bindings.get(request_key(sender_name, task_id))
        if (
            requested
            and is_task(requested)
            and is_party(requested, requested.requester, sender)
            and requested.executor.name == name
        ):
            return self._find_counterpart_session(requested, requested.executor)

        executed = self._bindings.get(request_key(name, task_id))
        if (
            executed
            and is_task(executed)
            and is_party(executed, executed.executor, sender)
            and executed.requester.name == name
        ):
            return self._find_counterpart_session(executed, executed.requester)

        raise AgentJamError(
            f'This session of "{sender_name}" isn\'t a party to task "{task_id}" with "{name}"'
        )

    def _find_counterpart_session(
        self, binding: Binding, counterpart: Member
    ) -> Member | None:
        if self.is_live(counterpart):
            return counterpart

        return None if binding.open else self.find_session(counterpart.name)

    def _bind(self, requester: str, binding: Binding) -> None:
        self._bindings[request_key(requester, binding.id)] = binding

    def _bind_run(self, recur: RecurEnvelope, executor: Member) -> None:
        if request_key(recur.sender, recur.task_id) in self._bindings:
            return

        schedule = self._bindings.get(request_key(recur.sender, recur.schedule_id))
        requester = (
            schedule.requester
            if schedule and self.is_live(schedule.requester)
            else self.find_session(recur.sender)
        )

        if requester is not None:
            self._bind(recur.sender, Binding(recur.task_id, "run", requester, executor))

    def _answer(self, asker: str, id: str) -> None:
        exchange = self._bindings.get(request_key(asker, id))
        if exchange is None:
            return

        exchange.open = False
        if exchange.conversation is not None:
            self._turns[exchange.conversation] = exchange

    def _accept(self, requester: str, id: str) -> None:
        binding = self._bindings.get(request_key(requester, id))
        if binding and binding.kind == "schedule":
            binding.open = False

    def _end(self, requester: str, id: str) -> None:
        if binding := self._bindings.get(request_key(requester, id)):
            binding.open = False

    def _release(
        self, binding: Binding, side: Side, abandoned: dict[Member, list[str]]
    ) -> None:
        is_run_requester = binding.kind == "run" and side == "requester"
        is_skipped = binding.held or is_kept(binding, side) or is_run_requester
        if not binding.open or is_skipped:
            return

        binding.open = False
        peer = binding.get_party(flip_side(side))
        if peer is binding.get_party(side) or not self.is_live(peer):
            return

        abandoned[peer] = [*abandoned.get(peer, []), binding.id]
