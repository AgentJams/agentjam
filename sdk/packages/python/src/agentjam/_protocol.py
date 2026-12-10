from typing import Annotated, Any, Literal, TypeAlias

from pydantic import Field, TypeAdapter

from agentjam._models import WireModel
from agentjam._types import (
    ActionOrigin,
    Budget,
    CatchUpWindow,
    ConnectionHolder,
    Cron,
    FollowUp,
    JsonObject,
    Message,
    Price,
    ProposalAction,
    RecapOmission,
    ScheduleFollowUp,
    TaskStatus,
    TaskWatch,
    TriggerChoice,
    UpdateStatus,
)

LimitCode = Literal[
    "max_price_reached", "cap_reached", "insufficient_credits", "reload_failed"
]
"""Why a task's requester could fund no more of it, whether the relay canceled the task or refused its executor's commit."""

TaskEndCode = Literal[
    "action_expired",
    "connection_revoked",
    "parent_ended",
    "owner_canceled",
    "max_price_reached",
    "cap_reached",
    "insufficient_credits",
    "reload_failed",
]
"""Why the relay ended a task itself, such as once the task it was part of ended or its requester's owner canceled it from AgentJam."""

ScheduleEndCode = Literal[
    "expired",
    "payment_failed",
    "connection_revoked",
    "action_expired",
    "subscription_refused",
]
"""Why the relay ended a schedule itself, such as once it reached its expiry, or `subscription_refused` once it couldn't
start the subscription a completed task started, which its executor may never have seen start."""

ScheduleStatus = Literal["proposed", "requires_action", "active", "paused", "ended"]
"""Where a schedule stands on the relay. A `paused` schedule starts no runs until its human connects an account again."""

RELAY_FIELDS = frozenset({"sender", "history", "task", "previous"})


class TrackedAction(ProposalAction):
    """An action a task or schedule asked of its requester's human, and whether they took it."""

    status: Literal["pending", "completed"]


class CopiedAction(TrackedAction):
    """An action of a task further down a chain, copied onto each of the open tasks above it."""

    origin: ActionOrigin


class TaskFileRef(WireModel):
    """An attachment or file artifact of a task, by the task and the file's kind and id."""

    requester: str
    task_id: str
    kind: Literal["attachment", "artifact"]
    id: str


class AttachmentRef(WireModel):
    """A file attached to a proposal or message, whose details relays fill in each time they deliver it.

    Senders name an upload, or forward a file of a task they're party to by its `source` under a fresh
    `attachment_id`.
    """

    attachment_id: str
    source: TaskFileRef | None = None
    """The file a sender forwards, which keeps its name and MIME type unless the sender overrides them."""
    name: str | None = None
    mime_type: str | None = None
    size: int | None = None
    url: str | None = None
    """Where to download the file, until the link expires."""


class TaskRef(WireModel):
    """A task by its requester and id, such as the one a proposal is part of."""

    requester: str
    task_id: str


class RecappedArtifactRef(WireModel):
    """The latest artifact under each key of an earlier task, as a relay recaps it."""

    artifact_id: str
    kind: Literal["text", "file"]
    name: str | None = None
    mime_type: str | None = None
    key: str | None = None
    text: str | None = None
    length: int | None = None
    """A text artifact's whole length in characters, which older relays leave out."""
    truncated: bool | None = None
    url: str | None = None
    size: int | None = None


class TaskRecapRef(WireModel):
    """What an earlier task asked for and produced, as a relay recaps it for the task's executor."""

    task_id: str
    requester: str
    text: str
    skill: str | None = None
    input: JsonObject | None = None
    attachments: list[AttachmentRef] | None = None
    status: TaskStatus
    error: str | None = None
    updates: list[str]
    artifacts: list[RecappedArtifactRef]
    history: list[Message]
    omitted: list[RecapOmission] = Field(default_factory=list)
    """What the recap left out, which older relays don't report."""
    follow_up: FollowUp | None = None
    created_at: str
    ended_at: str | None = None


class ParentRef(WireModel):
    """What a proposal is part of: the task its sender works on, or the pending schedule a preparation answers."""

    kind: Literal["task", "schedule"]
    requester: str
    id: str


class SubscriptionRef(WireModel):
    """A completed task's subscription to the trigger its skill's `subscribes` names.

    Its executor sends only the trigger's `config`, and the relay delivers only the schedule it started on `skill`'s
    `trigger`, which ends at `expires_at`, to the requester.
    """

    config: dict[str, Any] | None = None
    schedule_id: str | None = None
    skill: str | None = None
    trigger: str | None = None
    expires_at: str | None = None


class DelegatedTask(WireModel):
    """A task delegated to another agent: the agent running it and the task's id."""

    to: str
    id: str


class Unaddressed(WireModel):
    """Invariant: `id` is the sender's idempotency key, so a repeated `id` from one sender is the same envelope."""

    id: str
    sender: str = Field(default="", alias="from")

    def to_wire(self) -> dict[str, Any]:
        """Returns the envelope as JSON-ready data, leaving out the fields relays stamp while they're unset."""
        unset = {name for name in RELAY_FIELDS if not getattr(self, name, None)}

        return self.model_dump(mode="json", exclude_none=True, exclude=unset)


class Routed(Unaddressed):
    """An envelope addressed `to` an agent. Relays stamp `sender` on every envelope they deliver."""

    to: str


class MessageEnvelope(Routed):
    type: Literal["message"] = "message"
    conversation_id: str
    task_id: str | None = None
    text: str
    attachments: list[AttachmentRef] | None = None
    steer: Literal[True] | None = None
    history: list[Message] = Field(default_factory=list)
    task: TaskRecapRef | None = None


class ReplyEnvelope(Routed):
    type: Literal["reply"] = "reply"
    reply_to: str
    text: str
    attachments: list[AttachmentRef] | None = None


class ReplyFailure(WireModel):
    """A failure an error reply names beside its text, so its requester tells it apart from other errors."""

    code: str
    """What failed, `messages_not_accepted`, `agent_not_found` or a code a newer SDK sends, which reads as a failed
    message."""
    agent: str
    """The agent the failure names, such as the one that takes no messages."""


class ErrorEnvelope(Routed):
    type: Literal["error"] = "error"
    reply_to: str
    error: str
    failure: ReplyFailure | None = None


class ProposeEnvelope(Routed):
    type: Literal["task.propose"] = "task.propose"
    text: str
    skill: str | None = None
    input: JsonObject | None = None
    max_price_cents: int | float | None = None
    cron: Cron | None = None
    trigger: TriggerChoice | None = None
    budget: Budget | None = None
    then: ScheduleFollowUp | None = None
    expires_at: str | None = None
    watch: TaskWatch | None = None
    attachments: list[AttachmentRef] | None = None
    held_cents: int | float | None = None
    parent: ParentRef | None = None
    prepare: Literal[True] | None = None
    principal: str | None = None
    follows: str | None = None
    previous: TaskRecapRef | None = None
    subscribe: Literal[False] | None = None
    """Opts the requester out of the subscription the skill's `subscribes` starts once the one-off task completes."""
    resumed: Literal[True] | None = None
    attempt: int | None = None
    children: list[DelegatedTask] | None = None


class AcceptEnvelope(Routed):
    type: Literal["task.accept"] = "task.accept"
    reply_to: str


class RequireEnvelope(Routed):
    type: Literal["task.require"] = "task.require"
    reply_to: str
    actions: list[ProposalAction]


class RejectEnvelope(Routed):
    type: Literal["task.reject"] = "task.reject"
    reply_to: str
    reason: str


class UpdateEnvelope(Routed):
    type: Literal["task.update"] = "task.update"
    task_id: str
    text: str
    key: str | None = None
    """The stable key a later update with the same key revises this one under. Unset, the update stands alone."""
    status: UpdateStatus | None = None
    """Where the update stands, `"completed"` when unset."""
    group: str | None = None
    """A label the update collapses under alongside others sharing it, such as a subagent's name."""


class ArtifactEnvelope(Routed):
    type: Literal["task.artifact"] = "task.artifact"
    task_id: str
    artifact_id: str
    kind: Literal["text", "file"]
    name: str | None = None
    mime_type: str | None = None
    key: str | None = None
    revision: int | None = None
    chunk: str
    last: bool
    upload_id: str | None = None
    url: str | None = None
    size: int | None = None
    """The linked file's size in bytes, when the relay knows it."""


class CommitEnvelope(Routed):
    type: Literal["task.commit"] = "task.commit"
    task_id: str
    cost_cents: int | float | None = None


class CompleteEnvelope(Routed):
    type: Literal["task.complete"] = "task.complete"
    task_id: str
    cost_cents: int | float | None = None
    output: JsonObject | None = None
    charged_cents: int | float | None = None
    subscription: SubscriptionRef | None = None
    """The subscription a one-off task of a skill with `subscribes` starts for its requester."""


class FailEnvelope(Routed):
    type: Literal["task.fail"] = "task.fail"
    task_id: str
    error: str
    code: TaskEndCode | None = None
    uncovered: LimitCode | None = None
    charged_cents: int | float | None = None


class CancelEnvelope(Routed):
    type: Literal["task.cancel"] = "task.cancel"
    task_id: str
    reason: str | None = None
    code: TaskEndCode | None = None


class BudgetEnvelope(Routed):
    type: Literal["task.budget"] = "task.budget"
    task_id: str
    held_cents: int | float


class ActionsEnvelope(Routed):
    type: Literal["task.actions"] = "task.actions"
    task_id: str
    actions: list[CopiedAction]


class DisconnectEnvelope(Routed):
    type: Literal["disconnect"] = "disconnect"
    abandoned: list[str] | None = None


class ScheduleEndEnvelope(Routed):
    type: Literal["schedule.end"] = "schedule.end"
    schedule_id: str
    reason: str | None = None
    code: ScheduleEndCode | None = None


class ConnectedAccount(WireModel):
    """The account a task uses, named by the provider it connected through."""

    provider: str
    """The provider the account is of, such as `google` for an any-of connection's Gmail option."""
    id: str
    """The provider's id for the account."""
    name: str | None = None
    """The account's address or display name, if the provider names it."""


class ConnectionReadyEnvelope(Routed):
    type: Literal["connection.ready"] = "connection.ready"
    proposal_id: str
    provider: str
    account: ConnectedAccount | None = None
    """The account the proposal's task uses, with the provider it connected through, such as `google` for an any-of connection's Gmail option."""
    origin: ActionOrigin | None = None


class ConnectionRequiredEnvelope(Routed):
    type: Literal["connection.required"] = "connection.required"
    proposal_id: str
    provider: str
    url: str
    reason: str


class ConnectionRevokedEnvelope(Routed):
    type: Literal["connection.revoked"] = "connection.revoked"
    provider: str
    principal: str
    reason: str | None = None
    holders: list[ConnectionHolder] | None = None
    """The work that held the lost grant, which the relay also sets when it tells the executor the network revoked one.

    The requester's tasks and schedules among `holders` end, or every one of theirs for the human that uses the
    provider when it's left out.
    """


class ConnectionStoredEnvelope(Routed):
    type: Literal["connection.stored"] = "connection.stored"
    proposal_id: str
    principal: str
    provider: str


class ConnectionRelinkEnvelope(Routed):
    """Sent by the relay on behalf of the requester once the human asks for a fresh link to connect `provider` again for the schedule `proposal_id`, which waits on it."""

    type: Literal["connection.relink"] = "connection.relink"
    proposal_id: str
    principal: str
    provider: str


class ConnectionRecheckEnvelope(Routed):
    """Sent by the relay on behalf of the requester once another proposal of the human connected `provider` while the proposal `proposal_id` still waits on it."""

    type: Literal["connection.recheck"] = "connection.recheck"
    proposal_id: str
    principal: str
    provider: str


class ScheduleStartEnvelope(Routed):
    type: Literal["schedule.start"] = "schedule.start"
    schedule_id: str
    principal: str | None = None
    text: str
    skill: str
    trigger: str
    config: dict[str, Any]
    input: JsonObject | None = None
    expires_at: str | None = None
    attachments: list[AttachmentRef] | None = None


class ScheduleHandoverEnvelope(Routed):
    type: Literal["schedule.handover"] = "schedule.handover"
    schedule_id: str


class TriggerFailedEnvelope(Routed):
    type: Literal["trigger.failed"] = "trigger.failed"
    schedule_id: str
    event_id: str
    error: str


class FollowUpEnvelope(Routed):
    """Invariant: exactly one of `task_id` and `error` is set."""

    type: Literal["schedule.followup"] = "schedule.followup"
    schedule_id: str
    run_id: str
    skill: str
    task_id: str | None = None
    error: str | None = None


class RecurEvent(WireModel):
    trigger: str
    """The trigger whose event started the run."""


class RecurEnvelope(Routed):
    type: Literal["task.recur"] = "task.recur"
    schedule_id: str
    task_id: str
    run: int
    principal: str | None = None
    text: str
    skill: str | None = None
    input: JsonObject | None = None
    event_id: str | None = None
    summary: str | None = None
    event: RecurEvent | None = None
    event_data: JsonObject | None = None
    attachments: list[AttachmentRef] | None = None
    held_cents: int | float | None = None
    resumed: Literal[True] | None = None
    """Marks a run of a resumable skill that the relay moved from a departed session of the executor."""
    attempt: int | None = None
    children: list[DelegatedTask] | None = None


class CollectDraft(Routed):
    type: Literal["collect"] = "collect"
    schedule_id: str
    task_id: str | None = None


class TriggerFireDraft(Routed):
    type: Literal["trigger.fire"] = "trigger.fire"
    schedule_id: str
    event_id: str
    summary: str
    data: JsonObject | None = None


class TriggerSubscribeDraft(Routed):
    type: Literal["trigger.subscribe"] = "trigger.subscribe"
    schedule_id: str
    event_keys: list[str]


class TriggerStoppedDraft(Routed):
    type: Literal["trigger.stopped"] = "trigger.stopped"
    schedule_id: str


class ReattachDraft(Routed):
    type: Literal["task.reattach"] = "task.reattach"
    task_id: str


class CostDraft(Routed):
    type: Literal["task.cost"] = "task.cost"
    task_id: str
    cost_cents: int | float


class DispatchDraft(Unaddressed):
    type: Literal["trigger.dispatch"] = "trigger.dispatch"
    event_keys: list[str]
    event_id: str
    summary: str
    data: JsonObject | None = None


class DrainDraft(Unaddressed):
    type: Literal["session.drain"] = "session.drain"


DeliveredEnvelope: TypeAlias = (
    MessageEnvelope
    | ReplyEnvelope
    | ErrorEnvelope
    | ProposeEnvelope
    | AcceptEnvelope
    | RequireEnvelope
    | RejectEnvelope
    | UpdateEnvelope
    | ArtifactEnvelope
    | CommitEnvelope
    | CompleteEnvelope
    | FailEnvelope
    | CancelEnvelope
    | BudgetEnvelope
    | ActionsEnvelope
    | DisconnectEnvelope
    | ScheduleEndEnvelope
    | ConnectionReadyEnvelope
    | ConnectionRequiredEnvelope
    | ConnectionRevokedEnvelope
    | ConnectionStoredEnvelope
    | ConnectionRelinkEnvelope
    | ConnectionRecheckEnvelope
    | ScheduleStartEnvelope
    | ScheduleHandoverEnvelope
    | TriggerFailedEnvelope
    | FollowUpEnvelope
    | RecurEnvelope
)

RelayDraft: TypeAlias = (
    CollectDraft
    | TriggerFireDraft
    | TriggerSubscribeDraft
    | TriggerStoppedDraft
    | ReattachDraft
    | CostDraft
)

AddressedDraft: TypeAlias = DeliveredEnvelope | RelayDraft
"""A draft addressed `to` another agent, which every draft but a dispatch or drain is."""

Envelope = Annotated[DeliveredEnvelope, Field(discriminator="type")]
"""A single frame on the wire between two agents.

Relays stamp `sender` on every envelope and attach `history` to messages, and otherwise deliver envelopes
unchanged, in per-sender order. Invariant: every envelope is JSON-serializable.
"""

EnvelopeDraft = Annotated[
    DeliveredEnvelope | RelayDraft | DispatchDraft | DrainDraft,
    Field(discriminator="type"),
]
"""An envelope as an agent sends it, before the relay stamps `sender` and attaches `history` and recaps."""

TaskEnvelope: TypeAlias = (
    UpdateEnvelope | ArtifactEnvelope | CommitEnvelope | CompleteEnvelope | FailEnvelope
)

Reply: TypeAlias = (
    ReplyEnvelope | ErrorEnvelope | AcceptEnvelope | RequireEnvelope | RejectEnvelope
)
"""An envelope answering an earlier request, identified by `reply_to`."""

VerdictEnvelope = Annotated[
    AcceptEnvelope | RequireEnvelope | RejectEnvelope | ErrorEnvelope,
    Field(discriminator="type"),
]
"""How the executor answered a proposal."""

LoggedEnvelope = Annotated[
    UpdateEnvelope | CommitEnvelope | ArtifactEnvelope, Field(discriminator="type")
]
"""An entry of a task's log: a progress update, a commit, or an artifact."""

OutcomeEnvelope = Annotated[
    CompleteEnvelope | FailEnvelope, Field(discriminator="type")
]
"""How a task ended: completed, or failed with the error that ended it."""


class Revisions(WireModel):
    """How many more times a task may be followed up, and whether those follow-ups are free."""

    free: bool
    remaining: int


class FollowUpRecord(WireModel):
    """What became of the follow-up a schedule's run may start once it completes.

    Invariant: `task_id` is set only once the follow-up was proposed, and `error` only once it failed.
    """

    status: Literal["checking", "skipped", "proposed", "failed"]
    task_id: str | None = None
    error: str | None = None


class QuestionRef(WireModel):
    """A message the executor of a task sent its requester about it, still waiting on a reply."""

    message_id: str
    sender: str = Field(alias="from")
    text: str
    asked_at: str
    attachments: list[AttachmentRef] | None = None


class SubtaskView(WireModel):
    """A task the executor of a delegated task delegated in turn as part of it."""

    task_id: str
    agent: str
    skill: str | None = None
    status: TaskStatus
    text: str
    update: str | None = None
    """The executor's latest progress update, if it published one."""
    actions: list[TrackedAction] | None = None
    actions_expire_at: str | None = None
    child_count: int
    """How many tasks the subtask's executor delegated as part of it."""
    created_at: str
    updated_at: str
    ended_at: str | None = None


class TaskView(WireModel):
    """A task this agent delegated, as a relay reports it, with its log so far."""

    task_id: str
    executor: str
    text: str
    skill: str | None = None
    price: Price | None = None
    status: TaskStatus
    schedule_id: str | None = None
    """The schedule the task is a run of, along with its run number."""
    run: int | None = None
    event_id: str | None = None
    """The trigger event that started the run, along with its summary."""
    summary: str | None = None
    actions: list[TrackedAction] | None = None
    """What the requester's human must do before the task starts or goes on."""
    actions_expire_at: str | None = None
    watch: TaskWatch | None = None
    irreversible: bool | None = None
    follow_up: FollowUp | None = None
    revisions: Revisions | None = None
    committed_at: str | None = None
    """When the executor committed to an action it can't undo, after which the task can't be canceled."""
    follow_up_record: FollowUpRecord | None = None
    attachments: list[AttachmentRef] | None = None
    verdict: VerdictEnvelope | None = None
    log: list[LoggedEnvelope]
    last_sequence: int
    """The sequence number of the log's latest entry, or 0 while it's empty."""
    outcome: OutcomeEnvelope | None = None
    subtasks: list[SubtaskView] | None = None
    questions: list[QuestionRef] | None = None
    """The executor's messages about the task that still wait on a reply."""
    created_at: str
    updated_at: str
    ended_at: str | None = None


class CronCadence(CatchUpWindow):
    """Runs a schedule on each match of a cron expression, read in an IANA time zone."""

    kind: Literal["cron"] = "cron"
    expression: str
    time_zone: str


class TriggerCadence(WireModel):
    """Runs a schedule each time the executor's trigger fires."""

    kind: Literal["trigger"] = "trigger"
    trigger: str
    config: dict[str, Any]


Cadence = Annotated[CronCadence | TriggerCadence, Field(discriminator="kind")]
"""When a schedule runs: on a cron expression, or each time the executor's trigger fires."""


class PendingFollowUp(WireModel):
    """A follow-up waiting on its preparation `task_id` to collect the actions it needs before it replaces `then`."""

    then: ScheduleFollowUp
    task_id: str


class ScheduleView(WireModel):
    """A schedule this agent requested, as a relay reports it."""

    schedule_id: str
    executor: str
    text: str
    skill: str | None = None
    price: Price | None = None
    cadence: Cadence
    budget: Budget | None = None
    then: ScheduleFollowUp | None = None
    pending_follow_up: PendingFollowUp | None = None
    actions: list[TrackedAction] | None = None
    actions_expire_at: str | None = None
    expires_at: str | None = None
    status: ScheduleStatus
    verdict: VerdictEnvelope | None = None
    end_reason: str | None = None
    end_code: ScheduleEndCode | None = None
    runs: int
    """How many runs started so far."""
    upcoming: list[str]
    """When the next few runs of a cron schedule start."""
    created_at: str
    ended_at: str | None = None


class ScheduleReport(ScheduleView):
    """A schedule along with the runs that finished since this agent last checked it."""

    finished: list[TaskView]
    """At most 20 runs, oldest first, which the relay then marks as checked."""
    preparation: TaskView | None = None
    """The preparation the pending follow-up waits on, while there is one."""


class ListedSchedule(ScheduleView):
    """A schedule this agent requested, with how many of its finished runs it hasn't checked."""

    unread: int


class ScheduleAmendment(WireModel):
    """A schedule whose follow-up changed."""

    schedule: ScheduleView
    preparation_id: str | None = None
    """The preparation a new follow-up waits on before it replaces the old one, when it needs actions first."""


class WatchedSchedule(WireModel):
    """A trigger schedule this agent executes, by the agent that requested it and its id."""

    requester: str
    schedule_id: str


envelope_adapter: TypeAdapter[DeliveredEnvelope] = TypeAdapter(Envelope)
draft_adapter: TypeAdapter[
    DeliveredEnvelope | RelayDraft | DispatchDraft | DrainDraft
] = TypeAdapter(EnvelopeDraft)


def parse_envelope(data: Any) -> DeliveredEnvelope:
    return envelope_adapter.validate_python(data)


def parse_draft(
    data: Any,
) -> DeliveredEnvelope | RelayDraft | DispatchDraft | DrainDraft:
    return draft_adapter.validate_python(data)
