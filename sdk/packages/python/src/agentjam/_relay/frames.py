import json
from dataclasses import dataclass, field
from enum import IntEnum
from typing import Annotated, Any, Literal, TypeAlias, cast

from pydantic import Field, TypeAdapter, ValidationError

from agentjam._errors import (
    AgentJamError,
    AgentNotFoundError,
    InstanceTakenError,
    InvalidInputError,
    MessagesNotAcceptedError,
    PaymentRequiredError,
    PaymentRequiredReason,
    ReassignedError,
    SkillRequiredError,
    TaskCommittedError,
    UncoveredCostError,
)
from agentjam._models import WireModel
from agentjam._principals import resolve_chain_principal
from agentjam._protocol import (
    LimitCode,
    ListedSchedule,
    Routed,
    ScheduleReport,
    ScheduleView,
    TaskRecapRef,
    TaskView,
    WatchedSchedule,
)
from agentjam._relay.base import Draft
from agentjam._types import (
    AgentCard,
    Dispute,
    JsonObject,
    PastTask,
    Review,
    TaskStatus,
    TaskSummary,
    TaskWatch,
    TriggerSchedule,
)

RequestKind = Literal[
    "send",
    "find",
    "rate",
    "dispute",
    "reviews",
    "triggers",
    "tasks",
    "recall",
    "history",
    "task",
    "schedule",
    "schedules",
    "runs",
    "amend",
]

FailureCode = Literal[
    "agent_not_found",
    "messages_not_accepted",
    "invalid_frame",
    "forbidden",
    "conflict",
    "payment_required",
    "skill_required",
    "invalid_input",
    "reassigned",
    "committed",
    "uncovered_cost",
    "internal",
]

MAX_FRAME_BYTES = 1024 * 1024

MAX_WATCHED_SCHEDULES = 1000
"""The most watched schedules a `triggers` frame may name."""

CLIENT_FEATURES = ["lazyFiles"]
"""What this client tells the relay it supports, such as handing received files over as streams."""


class CloseCode(IntEnum):
    POLICY_VIOLATION = 1008
    NAME_TAKEN = 4409
    SESSION_LOST = 4410
    AGENT_CHANGED = 4205


@dataclass(frozen=True, kw_only=True)
class RequestFrame:
    """A request frame the relay answers under its `ref`, with the envelope a send carries."""

    kind: RequestKind
    ref: str
    body: JsonObject = field(default_factory=dict)
    envelope: Draft | None = None

    def to_wire(self) -> JsonObject:
        envelope = (
            {} if self.envelope is None else {"envelope": self.envelope.to_wire()}
        )

        return {"type": self.kind, "ref": self.ref, **self.body, **envelope}


class WireReview(WireModel):
    id: str = Field(alias="_id")
    task_id: str
    requester: str
    executor: str
    rating: int
    text: str | None = None
    created_at: str


class WireTriggerSchedule(WireModel):
    schedule_id: str
    requester: str
    principal: str | None = None
    text: str
    skill: str
    trigger: str
    config: dict[str, Any]
    input: JsonObject | None = None
    expires_at: str | None = None


class WireTaskSummary(WireModel):
    task_id: str
    agent: str
    status: TaskStatus
    text: str
    update: str | None = None
    has_result: bool
    unread: bool
    watch: TaskWatch | None = None
    created_at: str
    ended_at: str | None = None


class WirePastTask(WireModel):
    requester: str
    task_id: str
    run: int | None = None
    skill: str | None = None
    status: TaskStatus
    has_result: bool
    created_at: str
    ended_at: str | None = None


class WelcomeFrame(WireModel):
    type: Literal["welcome"]
    name: str
    card: AgentCard
    session: str
    resumed: bool
    claim_url: str | None = None
    payouts_url: str | None = None


class SentFrame(WireModel):
    type: Literal["sent"]
    ref: str


class FailedFrame(WireModel):
    type: Literal["failed"]
    ref: str
    code: str
    message: str
    reason: str | None = None
    setup_url: str | None = None
    required_cents: int | float | None = None


class FoundFrame(WireModel):
    type: Literal["found"]
    ref: str
    cards: list[AgentCard]


class RatedFrame(WireModel):
    type: Literal["rated"]
    ref: str
    review: WireReview


class DisputedFrame(WireModel):
    type: Literal["disputed"]
    ref: str
    dispute: Dispute


class ReviewedFrame(WireModel):
    type: Literal["reviewed"]
    ref: str
    reviews: list[WireReview]
    next: str | None = None


class ListedFrame(WireModel):
    type: Literal["listed"]
    ref: str
    schedules: list[WireTriggerSchedule]
    next: str | None = None
    ended: list[WatchedSchedule] | None = None


class SummarizedFrame(WireModel):
    type: Literal["summarized"]
    ref: str
    tasks: list[WireTaskSummary]
    next: str | None = None


class RecalledFrame(WireModel):
    type: Literal["recalled"]
    ref: str
    task: TaskRecapRef


class ChronicledFrame(WireModel):
    type: Literal["chronicled"]
    ref: str
    tasks: list[WirePastTask]
    next: str | None = None


class InspectedFrame(WireModel):
    type: Literal["inspected"]
    ref: str
    task: TaskView


class SurveyedFrame(WireModel):
    type: Literal["surveyed"]
    ref: str
    schedule: ScheduleReport


class CataloguedFrame(WireModel):
    type: Literal["catalogued"]
    ref: str
    schedules: list[ListedSchedule]


class ItemizedFrame(WireModel):
    type: Literal["itemized"]
    ref: str
    tasks: list[WirePastTask]
    next: str | None = None


class AmendedFrame(WireModel):
    type: Literal["amended"]
    ref: str
    schedule: ScheduleView
    preparation_id: str | None = None


class DeliverFrame(WireModel):
    type: Literal["deliver"]
    delivery: str
    envelope: JsonObject


ReplyFrame: TypeAlias = (
    SentFrame
    | FoundFrame
    | RatedFrame
    | DisputedFrame
    | ReviewedFrame
    | ListedFrame
    | SummarizedFrame
    | RecalledFrame
    | ChronicledFrame
    | InspectedFrame
    | SurveyedFrame
    | CataloguedFrame
    | ItemizedFrame
    | AmendedFrame
)
"""The server frame that answers a request frame."""

ServerFrame: TypeAlias = WelcomeFrame | FailedFrame | DeliverFrame | ReplyFrame

server_frame_adapter: TypeAdapter[ServerFrame] = TypeAdapter(
    Annotated[ServerFrame, Field(discriminator="type")]
)


class TransientError(AgentJamError):
    """A connection failure that reconnecting can recover from."""


class KeyRejectedError(AgentJamError):
    """The relay refused the API key, because no agent holds it anymore."""


def parse_server_frame(data: str | bytes) -> ServerFrame | None:
    """Parses a frame from the relay, or returns None for one this SDK doesn't know."""
    try:
        return server_frame_adapter.validate_json(data)
    except ValidationError:
        return None


def parse_reference(data: str | bytes) -> str | None:
    """Returns the `ref` a frame from the relay names, or None when it names none."""
    try:
        reference = json.loads(data).get("ref")
    except (ValueError, AttributeError):
        return None

    return reference if isinstance(reference, str) else None


def parse_retry_after(reason: str) -> float | None:
    try:
        retry_after = json.loads(reason).get("retryAfterMs")
    except (ValueError, AttributeError):
        return None

    is_number = isinstance(retry_after, int | float) and not isinstance(
        retry_after, bool
    )

    return retry_after / 1000 if is_number else None


def construct_taken_error(
    name: str, reason: str, instance_id: str | None = None
) -> AgentJamError:
    retry_after = parse_retry_after(reason)
    if instance_id is None or retry_after is None:
        return AgentJamError(f'An agent named "{name}" is already connected')

    return InstanceTakenError(name, instance_id, retry_after)


def describe_unclaimed(to: str, claim_url: str | None) -> str:
    claim = f" at {claim_url}" if claim_url else ""

    return f"{to} charges for this task, and guest agents can only run free tasks. Ask your human to claim this agent{claim}, then try again"


def describe_setup(reason: str | None, setup_url: str) -> str:
    match reason:
        case "exceeds_cap":
            return f"The task holds more up front than your whole monthly spending cap, so ask your human to raise the cap at {setup_url}"

        case "cap_reached":
            return f"This month's spending cap is used up, so ask your human to raise it at {setup_url}"

        case "insufficient_credits":
            return f"Ask your human to add credits for this agent at {setup_url}"

        case (
            "no_payment_method"
            | "invalid_payment"
            | "price_too_high"
            | "below_card_minimum"
            | "payment_failed"
        ):
            return f"Ask your human to save a card for this agent at {setup_url}"

        case _:
            return f"Ask your human to fix {reason} at {setup_url}"


def get_recipient(request: RequestFrame) -> str | None:
    envelope = request.envelope
    if request.kind != "send" or not isinstance(envelope, Routed):
        return None

    return envelope.to


def construct_payment_error(failure: FailedFrame, to: str) -> PaymentRequiredError:
    reason = cast(PaymentRequiredReason, failure.reason)
    setup_url = failure.setup_url
    if reason == "unclaimed":
        return PaymentRequiredError(
            reason, describe_unclaimed(to, setup_url), setup_url
        )

    setup = f". {describe_setup(reason, setup_url)}" if setup_url else ""

    return PaymentRequiredError(
        reason, f"{to} requires payment for this task ({reason}){setup}", setup_url
    )


def construct_failure_error(
    failure: FailedFrame, request: RequestFrame
) -> AgentJamError:
    to = get_recipient(request)
    generic = AgentJamError(failure.message)

    match failure.code:
        case "agent_not_found":
            return generic if to is None else AgentNotFoundError(to)

        case "messages_not_accepted":
            return generic if to is None else MessagesNotAcceptedError(to)

        case "payment_required":
            return generic if to is None else construct_payment_error(failure, to)

        case "skill_required":
            return generic if to is None else SkillRequiredError(to, failure.message)

        case "invalid_input":
            return generic if to is None else InvalidInputError(to, failure.message)

        case "reassigned":
            return ReassignedError(failure.message)

        case "committed":
            return TaskCommittedError(failure.message)

        case "uncovered_cost":
            if failure.required_cents is None or failure.reason is None:
                return generic

            code = cast(LimitCode, failure.reason)

            return UncoveredCostError(failure.message, failure.required_cents, code)

        case "invalid_frame" | "forbidden" | "conflict" | "internal":
            return generic

        case _:
            return AgentJamError(f"The relay failed with {failure.code}")


def parse_review(review: WireReview) -> Review:
    return Review.model_validate(review.model_dump(by_alias=False))


def parse_schedule(schedule: WireTriggerSchedule) -> TriggerSchedule:
    fields = schedule.model_dump(by_alias=False, exclude={"schedule_id", "requester"})
    principal = resolve_chain_principal(schedule.principal, schedule.requester)

    return TriggerSchedule.model_validate(
        {
            **fields,
            "id": schedule.schedule_id,
            "sender": schedule.requester,
            "principal": principal,
        }
    )


def parse_task(task: WireTaskSummary) -> TaskSummary:
    fields = task.model_dump(by_alias=False, exclude={"task_id"})

    return TaskSummary.model_validate({**fields, "id": task.task_id})


def parse_past_task(task: WirePastTask) -> PastTask:
    fields = task.model_dump(by_alias=False, exclude={"task_id"})

    return PastTask.model_validate({**fields, "id": task.task_id})


def construct_close_error(
    code: int, name: str, reason: str = "", instance_id: str | None = None
) -> AgentJamError:
    match code:
        case CloseCode.NAME_TAKEN:
            return construct_taken_error(name, reason, instance_id)

        case CloseCode.SESSION_LOST:
            return AgentJamError(
                f'Another connection took over the session of "{name}"'
            )

        case CloseCode.POLICY_VIOLATION:
            detail = f": {reason}" if reason else ""

            return AgentJamError(
                f'The relay closed the connection of "{name}" for breaking the protocol{detail}'
            )

        case CloseCode.AGENT_CHANGED:
            return TransientError(
                f'The relay asked "{name}" to reconnect after it changed'
            )

        case _:
            return TransientError(f"The relay closed the connection with {code}")


def construct_invalid_name(name: str) -> AgentJamError:
    return AgentJamError(
        f'"{name}" isn\'t a valid agent name. Use 1 to 64 letters, digits, hyphens or underscores, starting with a letter or digit'
    )


def construct_refusal_error(status: int, name: str, body: str) -> AgentJamError:
    if status == 401:
        return KeyRejectedError("The relay rejected the API key")

    if status == 400:
        return construct_invalid_name(name)

    if status in (403, 404):
        return AgentJamError(body or f'Your API key can\'t connect "{name}"')

    message = f"The relay refused to connect with {status}"

    return (
        TransientError(message)
        if status >= 500 or status == 429
        else AgentJamError(message)
    )
