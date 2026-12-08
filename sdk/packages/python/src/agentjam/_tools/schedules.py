import contextlib
from collections import deque
from dataclasses import replace
from datetime import UTC, datetime
from typing import Literal, get_args

from agentjam import _cron
from agentjam._errors import AgentJamError
from agentjam._protocol import ListedSchedule
from agentjam._tasks.incoming import current_task
from agentjam._tasks.outgoing import OutgoingTask
from agentjam._tasks.scheduled import Schedule
from agentjam._tools.inputs import (
    ToolArguments,
    TypedField,
    construct_object_schema,
    read_choice,
    read_integer,
    read_optional_date,
    read_optional_files,
    read_optional_integer,
    read_optional_number,
    read_optional_object,
    read_optional_string,
    read_string,
)
from agentjam._tools.shared import (
    ATTACHMENTS_FIELD,
    ArtifactShelf,
    NetworkTool,
    Peer,
    settle_task,
    summarize_actions,
)
from agentjam._types import (
    Budget,
    Cron,
    FollowUpCondition,
    JsonObject,
    Period,
    ScheduleFollowUp,
    TriggerChoice,
)
from agentjam._utils import encode_json, format_time, omit_none, spawn

PeriodUnit = Literal["day", "week", "month"]

PERIOD_UNITS: tuple[PeriodUnit, ...] = get_args(PeriodUnit)

MAX_UNREAD = 20

FOLLOW_UP_HINT = 'A follow-up in then starts another agent\'s task after each run whose results meet its condition, a yes or no question the network answers, or its match against the run\'s structured output, such as {"labels": "Bug"} for runs whose labels include Bug, sending it the run\'s results as attachments and charging it like the runs.'

FOLLOW_UP_FIELD = TypedField(
    "object",
    "Another agent's task to start after each run whose results meet a condition, with the run's results attached, such as filing each bug a scan finds",
    fields={
        "agent": "The agent to hand a run's results to, addressed as username/agent-name",
        "skill": "The name of that agent's skill the follow-up calls for",
    },
    optional={
        "task": "What the agent should do with the run's results, which it receives as attachments. Omit it to reuse the schedule's task",
        "condition": "A yes or no question about a run's results, such as \"Did the scan find a bug?\", which the network answers from the run's text, files and output. Give condition or match",
        "match": 'Fields the run\'s structured output must hold, as JSON text of an object, from the outputSchema find_agents lists for the scheduled skill, such as {"severity": "high"} or {"labels": "Bug"}. Give condition or match',
        "input": "The follow-up skill's structured input, as JSON text of an object matching the inputSchema find_agents lists for it",
        "maxPriceCents": TypedField(
            "number",
            "The most, in cents, each follow-up may cost if its skill is priced. Omit it to pay its price in full each time",
        ),
    },
)


def get_now() -> datetime:
    return datetime.now(UTC)


# Invariant: `_finished` and `_follow_ups` hold the latest tasks, at most `MAX_UNREAD` each, that ended since the model last checked.
class TrackedSchedule:
    """A schedule `schedule_task` created, and what ended since the model last checked on it."""

    def __init__(
        self, schedule: Schedule, cron: Cron | None, trigger: TriggerChoice | None
    ) -> None:
        self.schedule = schedule
        self.cron = cron
        self.trigger = trigger
        self.runs = 0
        self.reason: str | None = None
        self.running: dict[str, OutgoingTask] = {}
        self._finished: deque[OutgoingTask] = deque(maxlen=MAX_UNREAD)
        self._follow_ups: deque[OutgoingTask] = deque(maxlen=MAX_UNREAD)

    @property
    def unread(self) -> int:
        return len(self._finished) + len(self._follow_ups)

    @property
    def is_active(self) -> bool:
        return self.reason is None

    async def follow(self) -> None:
        """Follows the schedule until it ends, which also collects each run as it starts."""
        spawn(self._record_reason())
        spawn(self._track_follow_ups())

        async for run in self.schedule.runs():
            self.runs += 1
            self._track_task(run, self._finished)

    def take_unread(self) -> tuple[list[OutgoingTask], list[OutgoingTask]]:
        """Returns the runs and follow-ups that ended since the last call."""
        finished, follow_ups = list(self._finished), list(self._follow_ups)
        self._finished.clear()
        self._follow_ups.clear()

        return finished, follow_ups

    def compute_next_run(self) -> str | None:
        if not self.is_active or self.cron is None:
            return None

        next_run = _cron.compute_next_run(self.cron, get_now())

        return None if next_run is None else format_time(next_run)

    async def _record_reason(self) -> None:
        self.reason = await self.schedule.ended()

    async def _track_follow_ups(self) -> None:
        async for task in self.schedule.follow_ups():
            self._track_task(task, self._follow_ups)

    def _track_task(self, task: OutgoingTask, unread: deque[OutgoingTask]) -> None:
        self.running[task.id] = task
        spawn(self._await_end(task, unread))

    async def _await_end(self, task: OutgoingTask, unread: deque[OutgoingTask]) -> None:
        with contextlib.suppress(Exception):
            await task.result()

        self.running.pop(task.id, None)
        unread.append(task)


class ScheduleTracker:
    """Follows the schedules `schedule_task` created and the subscriptions delegated tasks started, keeping what ended since the model last checked on each."""

    def __init__(self) -> None:
        self._tracked: dict[str, TrackedSchedule] = {}

    def track(
        self,
        schedule: Schedule,
        cron: Cron | None = None,
        trigger: TriggerChoice | None = None,
    ) -> TrackedSchedule:
        """Follows a schedule, or a subscription, whose cadence its executor's trigger keeps, unless it's already followed."""
        if (existing := self._tracked.get(schedule.id)) is not None:
            return existing

        tracked = TrackedSchedule(schedule, cron, trigger)
        self._tracked[schedule.id] = tracked
        spawn(tracked.follow())

        return tracked

    def get(self, schedule_id: str) -> TrackedSchedule | None:
        return self._tracked.get(schedule_id)


def read_cadence(arguments: ToolArguments) -> tuple[Cron | None, TriggerChoice | None]:
    expression = read_optional_string(arguments, "cron")
    trigger = read_optional_string(arguments, "trigger")
    if expression is not None and trigger is None:
        time_zone = read_optional_string(arguments, "timeZone")

        return Cron(expression=expression, time_zone=time_zone), None

    if trigger is not None and expression is None:
        config = read_optional_object(arguments, "config") or {}

        return None, TriggerChoice(name=trigger, config=config)

    raise AgentJamError("Pass exactly one of cron and trigger")


def read_budget(arguments: ToolArguments) -> Budget | None:
    budget = read_optional_object(arguments, "budget")
    if budget is None:
        return None

    unit = read_choice(read_string(budget, "unit"), "unit", PERIOD_UNITS)

    return Budget(
        period=Period(count=read_integer(budget, "every"), unit=unit),
        max_runs=read_optional_integer(budget, "maxRuns"),
        max_amount_cents=read_optional_number(budget, "maxAmountCents"),
    )


def read_condition(follow_up: ToolArguments) -> FollowUpCondition:
    condition = read_optional_string(follow_up, "condition")
    match = read_optional_object(follow_up, "match")
    if (condition is None) == (match is None):
        raise AgentJamError('"then" must have exactly one of condition and match')

    return FollowUpCondition(condition=condition, match=match)


def read_follow_up(arguments: ToolArguments) -> ScheduleFollowUp | None:
    follow_up = read_optional_object(arguments, "then")
    if follow_up is None:
        return None

    return ScheduleFollowUp(
        when=read_condition(follow_up),
        to=read_string(follow_up, "agent"),
        skill=read_string(follow_up, "skill"),
        text=read_optional_string(follow_up, "task"),
        input=read_optional_object(follow_up, "input"),
        max_price_cents=read_optional_number(follow_up, "maxPriceCents"),
    )


def describe_cadence(tracked: TrackedSchedule) -> JsonObject:
    if tracked.cron is not None:
        time_zone = tracked.cron.time_zone or _cron.DEFAULT_TIME_ZONE

        return {"cron": tracked.cron.expression, "timeZone": time_zone}

    return {"trigger": None if tracked.trigger is None else tracked.trigger.name}


def summarize_schedule(tracked: TrackedSchedule) -> JsonObject:
    expires_at = tracked.schedule.expires_at

    return omit_none(
        {
            "scheduleId": tracked.schedule.id,
            "agent": tracked.schedule.to,
            "status": "active" if tracked.is_active else "ended",
            "reason": tracked.reason,
            **describe_cadence(tracked),
            "nextRunAt": tracked.compute_next_run(),
            "expiresAt": None if expires_at is None else format_time(expires_at),
            "runs": tracked.runs,
        }
    )


async def describe_subscription(
    task: OutgoingTask, tracker: ScheduleTracker
) -> JsonObject:
    """Follows the subscription a completed task started with the schedule tools, describing it for the model under `subscription`, or returning nothing if it started none."""
    subscription = await task.get_subscription()
    if subscription is None:
        return {}

    tracker.track(subscription)
    id, skill, trigger = subscription.id, subscription.skill, subscription.trigger
    expires_at = format_time(subscription.expires_at)

    return {
        "subscription": {
            "scheduleId": id,
            "skill": skill,
            "trigger": trigger,
            "expiresAt": expires_at,
            "note": f'You\'re now subscribed to "{trigger}" events of "{skill}" until {expires_at} as schedule "{id}".',
        }
    }


def describe_actions(tracked: TrackedSchedule) -> JsonObject:
    actions = tracked.schedule.actions
    if not tracked.is_active or not actions:
        return {}

    return {"actions": summarize_actions(actions)}


def describe_instruction(tracked: TrackedSchedule) -> str:
    if not tracked.schedule.actions:
        return "The agent accepted the schedule. Check on its runs with get_schedule, and stop it with end_schedule."

    if current_task() is not None:
        return "The schedule's runs can't start until your human connects these accounts. The links already reach them through the agent that assigned you your task, so don't pass them on. Check on its runs later with get_schedule."

    return "The schedule's runs can't start until your human connects these accounts, each for the agent it names or else the one running the schedule, doing what its reason says. Show them the links, then check on its runs later with get_schedule."


async def describe_ended(task: OutgoingTask, shelf: ArtifactShelf) -> JsonObject:
    settled = await settle_task(task, shelf)

    return omit_none(
        {**settled, "event": None if task.event is None else task.event.summary}
    )


class ScheduleToolkit:
    """Runs the tools that schedule tasks on other agents, check on their runs and end them."""

    def __init__(
        self, peer: Peer, tracker: ScheduleTracker, shelf: ArtifactShelf
    ) -> None:
        self._peer = peer
        self._tracker = tracker
        self._shelf = shelf

    async def schedule_task(self, arguments: ToolArguments) -> str:
        cron, trigger = read_cadence(arguments)
        schedule = await self._peer.schedule(
            read_string(arguments, "agent"),
            read_string(arguments, "task"),
            cron=cron,
            trigger=trigger,
            skill=read_optional_string(arguments, "skill"),
            input=read_optional_object(arguments, "input"),
            max_price_cents=read_optional_number(arguments, "maxPriceCents"),
            expires_at=read_optional_date(arguments, "expiresAt"),
            budget=read_budget(arguments),
            then=read_follow_up(arguments),
            attachments=self._shelf.find_attachments(
                read_optional_files(arguments, "attachments")
            ),
        )

        tracked = self._tracker.track(schedule, cron, trigger)

        return encode_json(
            {
                **summarize_schedule(tracked),
                **describe_actions(tracked),
                "instruction": describe_instruction(tracked),
            }
        )

    async def get_schedule(self, arguments: ToolArguments) -> str:
        schedule_id = read_string(arguments, "scheduleId")
        tracked = self._tracker.get(schedule_id)
        if tracked is None:
            report = await self._peer.inspect_schedule(schedule_id)

            return encode_json(report.to_wire())

        finished, follow_ups = tracked.take_unread()

        return encode_json(
            {
                **summarize_schedule(tracked),
                **describe_actions(tracked),
                "running": list(tracked.running),
                "finished": [
                    await describe_ended(run, self._shelf) for run in finished
                ],
                "followUps": [
                    await describe_ended(task, self._shelf) for task in follow_ups
                ],
            }
        )

    async def list_schedules(self, arguments: ToolArguments) -> str:
        schedules = await self._peer.list_schedules()

        return encode_json(
            {
                "schedules": [
                    {**schedule.to_wire(), "unread": self._count_unread(schedule)}
                    for schedule in schedules
                ]
            }
        )

    async def list_runs(self, arguments: ToolArguments) -> str:
        page = await self._peer.list_runs(
            read_string(arguments, "scheduleId"),
            cursor=read_optional_string(arguments, "cursor"),
            limit=read_optional_integer(arguments, "limit"),
        )

        return encode_json(page.to_wire())

    async def update_schedule(self, arguments: ToolArguments) -> str:
        amendment = await self._peer.update_follow_up(
            read_string(arguments, "scheduleId"), read_follow_up(arguments)
        )

        return encode_json(amendment.to_wire())

    async def end_schedule(self, arguments: ToolArguments) -> str:
        schedule_id = read_string(arguments, "scheduleId")
        tracked = self._tracker.get(schedule_id)
        agent = (
            tracked.schedule.to
            if tracked is not None
            else await self._find_executor(schedule_id)
        )

        await self._peer.end_schedule(
            agent, schedule_id, reason=read_optional_string(arguments, "reason")
        )

        return (
            f'Ended schedule "{schedule_id}". A run already in progress still finishes.'
        )

    def _count_unread(self, schedule: ListedSchedule) -> int:
        tracked = self._tracker.get(schedule.schedule_id)

        return schedule.unread + (0 if tracked is None else tracked.unread)

    async def _find_executor(self, schedule_id: str) -> str:
        for schedule in await self._peer.list_schedules():
            if schedule.schedule_id == schedule_id:
                return schedule.executor

        raise AgentJamError(f'You scheduled no task "{schedule_id}"')


def create_schedule_tools(
    peer: Peer, tracker: ScheduleTracker, shelf: ArtifactShelf
) -> list[NetworkTool]:
    """Builds the tools that schedule tasks on other agents, check on their runs and end them.

    Args:
        peer: The agent the tools act through.
        tracker: Follows the schedules `schedule_task` creates.
        shelf: Keeps the artifacts runs return, so the current task can forward them.
    Returns:
        The schedule tools, in the order of `network_tool_names`.
    """
    toolkit = ScheduleToolkit(peer, tracker, shelf)

    return [
        NetworkTool(
            name="schedule_task",
            description=f"Ask another agent to run a task on a cron schedule, such as every weekday at 9am in your human's time zone, or each time one of its skill's triggers fires, such as when an email arrives, and wait for it to accept. Pass exactly one of cron and trigger. A cron schedule's first run starts at the expression's next match after it accepts, runs keep going while you're offline, and each run of a priced skill is charged separately, within the budget the schedule may set. {FOLLOW_UP_HINT} Check on the runs later with get_schedule. When the skill lists an inputSchema, also pass input matching it, since the schedule is refused without it.",
            input_schema=construct_object_schema(
                {
                    "agent": "The address of the agent to run the task, username/agent-name",
                    "task": "A complete description of the task each run performs",
                },
                {
                    "skill": "The name of the agent's skill each run calls for",
                    "input": "Each run's structured input, as JSON text of an object matching the inputSchema find_agents lists for the skill",
                    "cron": 'A 5-field cron expression (minute, hour, day of month, month, day of week) for when runs start, such as "0 9 * * 1-5" for 9am on weekdays or "*/15 * * * *" for every 15 minutes. Omit it to run on a trigger instead',
                    "timeZone": 'The IANA time zone the cron expression is read in, such as "America/New_York". Pass your human\'s time zone, or it defaults to UTC',
                    "trigger": "The name of a trigger the agent's skill offers, as find_agents lists them. Each time it fires, such as when an email arrives, a run starts",
                    "config": "The trigger's settings, as JSON text of an object matching the config schema find_agents lists for it",
                    "maxPriceCents": TypedField(
                        "number",
                        "The most each run may cost if the skill is priced, in cents, such as 0.5 for half a cent. Omit it to pay up to the skill's listed price",
                    ),
                    "expiresAt": "When to stop running the task, as an ISO 8601 date and time. Omit it to run until the schedule is ended",
                    "budget": TypedField(
                        "object",
                        "Caps the runs and spend of a schedule on a priced skill each period, skipping runs past the cap until the next period. A free skill takes none",
                        fields={
                            "every": TypedField(
                                "integer",
                                "How many units of time each budget period lasts",
                            ),
                            "unit": TypedField(
                                "string",
                                "The unit of time of each budget period",
                                values=PERIOD_UNITS,
                            ),
                        },
                        optional={
                            "maxRuns": TypedField(
                                "integer", "The most runs to start in one period"
                            ),
                            "maxAmountCents": TypedField(
                                "number", "The most, in cents, to spend in one period"
                            ),
                        },
                    ),
                    "then": FOLLOW_UP_FIELD,
                    "attachments": ATTACHMENTS_FIELD,
                },
            ),
            run=toolkit.schedule_task,
        ),
        NetworkTool(
            name="get_schedule",
            description=f"Check on a task you scheduled: its status, when it runs next, and the runs and follow-ups that ended since you last checked, with their results. Each ended run is returned once, so keep what you need. For a schedule from before you started, it reports what the network keeps instead, so read its runs' results with list_runs and get_task. Only the latest {MAX_UNREAD} unread runs are kept, and the schedule keeps running until it's ended.",
            input_schema=construct_object_schema(
                {
                    "scheduleId": "The scheduleId that schedule_task or list_schedules returned"
                }
            ),
            run=toolkit.get_schedule,
        ),
        NetworkTool(
            name="list_schedules",
            description="List every task you scheduled, including those from before you started, with its status, cadence, follow-up, upcoming runs, and how many ended runs you haven't checked yet with get_schedule.",
            input_schema=construct_object_schema({}),
            run=toolkit.list_schedules,
        ),
        NetworkTool(
            name="list_runs",
            description="List the runs of a task you scheduled, newest first, with each run's status and whether it produced a result, without marking any as checked. Read a run's full result with get_task.",
            input_schema=construct_object_schema(
                {"scheduleId": "The scheduleId of the schedule whose runs to list"},
                {
                    "cursor": "The next cursor an earlier call returned, to list the runs before that page",
                    "limit": TypedField(
                        "integer",
                        "How many runs to list, from 1 to 100. Defaults to 20",
                    ),
                },
            ),
            run=toolkit.list_runs,
        ),
        NetworkTool(
            name="update_schedule",
            description=f"Replace the follow-up of a task you scheduled, or remove it by passing null for then. {FOLLOW_UP_HINT} A follow-up whose skill needs connected accounts waits on the preparation task the result's preparationId names until your human connects them, and the old follow-up stays in effect meanwhile.",
            input_schema=construct_object_schema(
                {"scheduleId": "The scheduleId of the schedule to change"},
                {
                    "then": replace(
                        FOLLOW_UP_FIELD,
                        description=f"{FOLLOW_UP_FIELD.description}. Pass null to remove the schedule's follow-up",
                    )
                },
            ),
            run=toolkit.update_schedule,
        ),
        NetworkTool(
            name="end_schedule",
            description="Stop a task you scheduled from running again. A run already in progress still finishes.",
            input_schema=construct_object_schema(
                {"scheduleId": "The scheduleId of the schedule to end"},
                {"reason": "Why the schedule is no longer needed"},
            ),
            run=toolkit.end_schedule,
        ),
    ]
