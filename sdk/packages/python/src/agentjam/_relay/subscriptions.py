from dataclasses import dataclass
from datetime import datetime, timedelta

from agentjam._errors import AgentJamError
from agentjam._inputs import config_problem
from agentjam._protocol import CompleteEnvelope, ProposeEnvelope, SubscriptionRef
from agentjam._relay import schedules
from agentjam._relay.schedules import ScheduleRecord
from agentjam._relay.sessions import request_key
from agentjam._subscriptions import construct_subscription_id
from agentjam._types import (
    AgentCard,
    Period,
    SkillSubscription,
    TriggerCard,
    TriggerChoice,
)
from agentjam._utils import format_time

DAYS_PER_UNIT = {"day": 1, "week": 7}


@dataclass(frozen=True)
class ProposedTask:
    skill: str | None
    principal: str | None
    is_preparation: bool
    is_opted_out: bool


@dataclass(frozen=True)
class StartedSubscription:
    """A subscription a completed task starts, along with that task's id."""

    task_id: str
    schedule: ScheduleRecord


@dataclass(frozen=True)
class Completion:
    """A completion as the requester receives it, and the subscription it starts, if any."""

    completion: CompleteEnvelope
    started: StartedSubscription | None = None


def compute_expiry(period: Period, start: datetime) -> datetime:
    if period.unit != "month":
        return start + timedelta(days=period.count * DAYS_PER_UNIT[period.unit])

    months = start.month - 1 + period.count
    first = start.replace(year=start.year + months // 12, month=months % 12 + 1, day=1)

    return first + timedelta(days=start.day - 1)


def construct_schedule_text(
    task_id: str, name: str, trigger: TriggerCard | None
) -> str:
    """Describes the runs of a subscription by the trigger events they report."""
    text = f'Report each "{name}" event of the subscription task "{task_id}" started'

    return f"{text}: {trigger.description}" if trigger and trigger.description else text


def find_subscribes(card: AgentCard, skill: str | None) -> SkillSubscription | None:
    found = next((each for each in card.skills if each.name == skill), None)

    return None if found is None else found.subscribes


def find_trigger(card: AgentCard, subscribes: SkillSubscription) -> TriggerCard | None:
    target = next((each for each in card.skills if each.name == subscribes.skill), None)
    triggers = [] if target is None else target.triggers or []

    return next((each for each in triggers if each.name == subscribes.trigger), None)


class SubscriptionBook:
    """Starts the subscriptions that the skills of one-off tasks proposed through a `MemoryRelay` declare once they complete."""

    def __init__(self) -> None:
        self._tasks: dict[str, ProposedTask] = {}

    def propose(self, proposal: ProposeEnvelope) -> None:
        """Records a one-off proposal, whose completion may start a subscription."""
        if proposal.cron is not None or proposal.trigger is not None:
            return

        self._tasks[request_key(proposal.sender, proposal.id)] = ProposedTask(
            skill=proposal.skill,
            principal=proposal.principal,
            is_preparation=proposal.prepare is True,
            is_opted_out=proposal.subscribe is False,
        )

    def complete(self, envelope: CompleteEnvelope, card: AgentCard) -> Completion:
        """Checks a completion against the `subscribes` of its task's skill on the executor's `card`, swapping the
        executor's config for the subscription it starts.

        Raises:
            AgentJamError: If a task that must start a subscription leaves it out, or one that can't starts one.
        """
        subscription, task_id = envelope.subscription, envelope.task_id
        completion = envelope.model_copy(update={"subscription": None})
        key = request_key(envelope.to, task_id)
        task = self._tasks.get(key)
        subscribes = (
            None
            if task is None or task.is_preparation
            else find_subscribes(card, task.skill)
        )

        if task is None or subscribes is None:
            if subscription is not None:
                raise AgentJamError(
                    f'Task "{task_id}" can\'t start a subscription, since only a one-off task of a skill with subscribes can'
                )

            return Completion(completion)

        if task.is_opted_out or (subscription is None and subscribes.optional):
            del self._tasks[key]

            return Completion(completion)

        config = None if subscription is None else subscription.config
        if config is None:
            raise AgentJamError(
                f'The "{task.skill}" skill subscribes its requester, so task "{task_id}" must complete with a subscription'
            )

        trigger = find_trigger(card, subscribes)
        if trigger is not None and (problem := config_problem(trigger, config)):
            raise AgentJamError(problem)

        del self._tasks[key]

        expires_at = compute_expiry(subscribes.expires_after, schedules.get_now())
        schedule = ScheduleRecord(
            id=construct_subscription_id(task_id),
            requester=envelope.to,
            executor=envelope.sender,
            principal=task.principal,
            text=construct_schedule_text(task_id, subscribes.trigger, trigger),
            skill=subscribes.skill,
            input=None,
            attachments=None,
            cron=None,
            trigger=TriggerChoice(name=subscribes.trigger, config=config),
            expires_at=expires_at,
        )
        started = SubscriptionRef(
            schedule_id=schedule.id,
            skill=subscribes.skill,
            trigger=subscribes.trigger,
            expires_at=format_time(expires_at),
        )

        return Completion(
            completion.model_copy(update={"subscription": started}),
            StartedSubscription(task_id, schedule),
        )
