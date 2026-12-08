import asyncio
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from datetime import datetime
from typing import TYPE_CHECKING, Any, TypeAlias, TypeGuard

from agentjam._connections import CredentialSource
from agentjam._cron import DEFAULT_TIME_ZONE
from agentjam._downloads import FileReceiver
from agentjam._errors import AgentJamError, TaskRejectedError, describe_error
from agentjam._inputs import ParsedValue, SchemaField, is_stored_schema
from agentjam._principals import resolve_chain_principal
from agentjam._protocol import (
    AcceptEnvelope,
    ErrorEnvelope,
    MessageEnvelope,
    ProposeEnvelope,
    RecurEnvelope,
    RejectEnvelope,
    Reply,
    ReplyEnvelope,
    RequireEnvelope,
    ScheduleStartEnvelope,
)
from agentjam._recaps import recap_from_wire
from agentjam._secrets import is_secret_source
from agentjam._tasks.incoming import IncomingTask, ParsedInput
from agentjam._tasks.outgoing import OutgoingTask
from agentjam._tools.network import pick_tools
from agentjam._tools.shared import NetworkTool, ToolName
from agentjam._types import (
    ActionRequest,
    AgentCard,
    Attachment,
    Message,
    Proposal,
    ProposalAction,
    SkillHandler,
    TaskStatus,
    TaskWatch,
    TriggerEvent,
    TriggerSchedule,
)
from agentjam._utils import logger

if TYPE_CHECKING:
    from agentjam._agent import Agent

VerdictEnvelope: TypeAlias = (
    AcceptEnvelope | RequireEnvelope | RejectEnvelope | ErrorEnvelope
)
"""How an agent answers a proposal."""

DEFAULT_TIMEOUT = 30.0

DEDUPE_WINDOW = 10 * 60.0

NO_REVIEWS = "This relay doesn't support reviews"

NO_DISPUTES = "This relay doesn't support disputes"

NO_TASK_LIST = "This relay doesn't list tasks"

NO_RECALL = "This relay doesn't recall tasks"

NO_HISTORY = "This relay doesn't keep task history"

NO_TASKS = "This relay doesn't keep tasks"

NO_SCHEDULES = "This relay doesn't keep schedules"

STEERED = (
    "Passed your message to the running task, which reads it before its next step."
)

NO_UPLOADS = "This relay doesn't take attachments"

NO_FILE_ARTIFACTS = "This relay doesn't store files, so tasks can't deliver them"

MAX_ATTACHMENTS = 10

UNTASKED_ATTACHMENTS = (
    "Only a message about a task, or a reply to one, can carry attachments"
)

UNTASKED_STEER = "Only a message about a task can steer it"

MAX_TASK_PAGE = 100

OPEN_STATUSES: list[TaskStatus] = ["proposed", "requires_action", "working"]

NO_WATCH_HANDLER = "Pass on_watch_resolved to connect() to watch delegated tasks"


@dataclass(frozen=True)
class Judgment:
    verdict: VerdictEnvelope
    attachments: list[Attachment] = field(default_factory=list)
    parsed_input: ParsedInput | None = None
    preparations: list[OutgoingTask] = field(default_factory=list)


@dataclass(frozen=True)
class Preparation:
    task: OutgoingTask
    actions: list[ProposalAction]


@dataclass(frozen=True)
class ReceivedTask:
    attachments: list[Attachment]
    parsed_input: ParsedInput | None
    failure: Exception | None


@dataclass(frozen=True)
class ShownLinks:
    """The links the caller already printed, which connecting doesn't repeat."""

    claim_url: str | None = None
    payouts_url: str | None = None


def construct_unfollowed(reason: str) -> AgentJamError:
    return AgentJamError(
        f"{reason}. The task keeps running, and collect() reattaches it after reconnecting"
    )


def compute_key(peer: str, id: str) -> str:
    return f"{peer}/{id}"


def to_message(envelope: MessageEnvelope) -> Message:
    return Message(
        id=envelope.id,
        sender=envelope.sender,
        to=envelope.to,
        conversation_id=envelope.conversation_id,
        text=envelope.text,
    )


def log_error(error: Exception) -> None:
    logger.error(describe_error(error), exc_info=error)


def warn_guest(name: str, claim_url: str) -> None:
    logger.warning(
        f'"{name}" is a guest agent, which runs only free tasks until its human claims it at {claim_url}'
    )


def warn_payouts(name: str, payouts_url: str) -> None:
    logger.warning(
        f'"{name}" takes only free tasks until your human sets up payouts at {payouts_url}'
    )


async def log_run(run: OutgoingTask, agent: "Agent") -> None:
    try:
        artifacts = await run.result()
        logger.info(
            f"Run {run.id} of schedule {run.schedule_id} with {run.to} completed with {len(artifacts)} artifacts"
        )
    except Exception as error:
        logger.warning(
            f"Run {run.id} of schedule {run.schedule_id} with {run.to} failed: {describe_error(error)}"
        )


async def log_follow_up(task: OutgoingTask, agent: "Agent") -> None:
    try:
        artifacts = await task.result()
        logger.info(
            f"Follow-up {task.id} with {task.to} completed with {len(artifacts)} artifacts"
        )
    except Exception as error:
        logger.warning(
            f"Follow-up {task.id} with {task.to} failed: {describe_error(error)}"
        )


def describe_action(action: ProposalAction) -> str:
    account = (
        f"their {action.provider} account for {action.origin.executor}"
        if action.origin
        else f"their {action.provider} account"
    )

    return (
        f"{account} ({action.reason}) at {action.url}"
        if action.reason
        else f"{account} at {action.url}"
    )


def warn_actions(request: ActionRequest, agent: "Agent") -> None:
    links = " and ".join(describe_action(action) for action in request.actions)
    blocked = (
        "can't go on with"
        if any(action.origin or action.reason for action in request.actions)
        else "can't start"
    )

    logger.warning(
        f"{request.peer} {blocked} {request.proposal_id} until your human connects {links}"
    )


def warn_revoking(
    name: str, proposal: ProposeEnvelope, sources: Iterable[CredentialSource]
) -> None:
    providers = [
        source.provider
        for source in sources
        if source.revoke_on_end and not is_secret_source(source)
    ]
    if not providers:
        return

    logger.warning(
        f'"{name}" prepares the "{proposal.skill}" skill for {proposal.sender}, but its {" and ".join(providers)} connection revokes each grant once nothing uses it, so the work it prepares for asks the human to connect again. Turn off revoke_on_end to keep the grant for it'
    )


def is_run(task: OutgoingTask | IncomingTask) -> bool:
    return task.schedule_id is not None


def is_watched(watch: TaskWatch | None) -> TypeGuard[TaskWatch]:
    return watch is not None and watch is not False


def resolve_principal(principal: str | None, requester: str) -> str:
    return principal if principal is not None else requester


def pick_network_tools(
    tools: list[NetworkTool], chosen: bool | Sequence[ToolName]
) -> list[NetworkTool]:
    if isinstance(chosen, bool):
        return tools if chosen else []

    return pick_tools(tools, chosen)


def adopt_reply(reply: Reply) -> ReplyEnvelope:
    if not isinstance(reply, ReplyEnvelope):
        raise construct_unexpected(reply)

    return reply


def assert_accepted(executor: str, reply: Reply) -> AcceptEnvelope | RequireEnvelope:
    if isinstance(reply, RejectEnvelope):
        raise TaskRejectedError(executor, reply.reason)

    if not isinstance(reply, AcceptEnvelope | RequireEnvelope):
        raise construct_unexpected(reply)

    return reply


def is_schedule(proposal: ProposeEnvelope) -> bool:
    return proposal.cron is not None or proposal.trigger is not None


def is_accepting(verdict: VerdictEnvelope) -> bool:
    return isinstance(verdict, AcceptEnvelope | RequireEnvelope)


def list_actions(verdict: VerdictEnvelope | Reply) -> list[ProposalAction]:
    return verdict.actions if isinstance(verdict, RequireEnvelope) else []


def list_own_providers(verdict: VerdictEnvelope) -> list[str]:
    return [
        action.provider for action in list_actions(verdict) if action.origin is None
    ]


async def await_preparations(preparations: Sequence[OutgoingTask]) -> None:
    await asyncio.gather(
        *(preparation.result() for preparation in preparations), return_exceptions=True
    )


def construct_unexpected(reply: Reply) -> AgentJamError:
    return AgentJamError(f"{reply.sender} sent an unexpected {reply.type}")


def parse_time(value: str | None) -> datetime | None:
    return None if value is None else datetime.fromisoformat(value)


def construct_event(recur: RecurEnvelope) -> TriggerEvent | None:
    if recur.event_id is None:
        return None

    return TriggerEvent(
        id=recur.event_id,
        summary=recur.summary if recur.summary is not None else "",
        data=recur.event_data,
    )


def construct_trigger_schedule(start: ScheduleStartEnvelope) -> TriggerSchedule:
    return TriggerSchedule(
        id=start.schedule_id,
        sender=start.sender,
        principal=resolve_chain_principal(start.principal, start.sender),
        text=start.text,
        skill=start.skill,
        trigger=start.trigger,
        config=start.config,
        input=start.input,
        expires_at=parse_time(start.expires_at),
    )


@dataclass(frozen=True, slots=True)
class ParsedProposal:
    """What a proposal's skill and trigger schemas parsed of it, where this process runs them."""

    input: ParsedValue | None = None
    config: ParsedValue | None = None


def to_proposal(
    proposal: ProposeEnvelope,
    attachments: list[Attachment],
    files: FileReceiver,
    parsed: ParsedProposal,
) -> Proposal:
    cron = proposal.cron
    trigger = proposal.trigger

    return Proposal(
        sender=proposal.sender,
        principal=resolve_chain_principal(proposal.principal, proposal.sender),
        text=proposal.text,
        skill=proposal.skill,
        input=proposal.input if parsed.input is None else parsed.input.value,
        cron=(
            cron
            if cron is None or cron.time_zone is not None
            else cron.model_copy(update={"time_zone": DEFAULT_TIME_ZONE})
        ),
        trigger=trigger
        if trigger is None or parsed.config is None
        else trigger.model_copy(update={"config": parsed.config.value}),
        budget=proposal.budget,
        expires_at=parse_time(proposal.expires_at),
        attachments=attachments,
        follows=proposal.follows,
        previous=None
        if proposal.previous is None
        else recap_from_wire(proposal.previous, files),
        subscribe=proposal.subscribe is not False,
    )


def construct_missing(card: AgentCard, part: str) -> AgentJamError:
    return AgentJamError(
        f'"{card.name}" has no {part} on the relay, so this process can\'t handle it. Add it with update() or on the dashboard, or leave it out of the skills you pass to connect()'
    )


def construct_stale_schema(
    card: AgentCard, skill: str, field: SchemaField
) -> AgentJamError:
    return AgentJamError(
        f'The {field} schema of the "{skill}" skill differs from the one "{card.name}" has on the relay, which validates its tasks\' {field}. Push it with update() or on the dashboard, or leave {field} out of the skills you pass to connect()'
    )


def assert_stored(card: AgentCard, handlers: Sequence[SkillHandler[Any, Any]]) -> None:
    for handler in handlers:
        name = handler.name
        stored = next((skill for skill in card.skills if skill.name == name), None)
        if stored is None:
            raise construct_missing(card, f'skill named "{name}"')

        if handler.input is not None and not is_stored_schema(
            name, "input", handler.input, stored.input_schema
        ):
            raise construct_stale_schema(card, name, "input")

        if handler.output is not None and not is_stored_schema(
            name, "output", handler.output, stored.output_schema
        ):
            raise construct_stale_schema(card, name, "output")

        known_triggers = {known.name for known in stored.triggers or []}
        trigger = next(
            (
                handled
                for handled in handler.triggers or {}
                if handled not in known_triggers
            ),
            None,
        )
        if trigger is not None:
            raise construct_missing(card, f'"{trigger}" trigger on its "{name}" skill')

        known_providers = {known.provider for known in stored.connections or []}
        connection = next(
            (
                declared
                for declared in handler.connections or []
                if declared.provider not in known_providers
            ),
            None,
        )
        if connection is not None:
            raise construct_missing(
                card, f'{connection.provider} connection on its "{name}" skill'
            )


def assert_distinct(tools: Sequence[NetworkTool], tool_names: Sequence[str]) -> None:
    collision = next((tool for tool in tools if tool.name in tool_names), None)
    if collision is None:
        return

    raise AgentJamError(
        f'Your agent already has a tool named "{collision.name}", which is also a network tool. Rename it, or leave it out of network_tools in connect().'
    )
