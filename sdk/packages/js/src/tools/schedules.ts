import { computeNextRun, DEFAULT_TIME_ZONE } from "../cron.js";
import { AgentJamError } from "../errors.js";
import { currentTask } from "../tasks/incoming.js";
import type { OutgoingTask } from "../tasks/outgoing.js";
import type { Schedule } from "../tasks/scheduled.js";
import type {
  Budget,
  Cron,
  FollowUpCondition,
  ScheduleFollowUp,
  TriggerChoice,
} from "../types.js";
import {
  choice,
  type Field,
  type Input,
  integer,
  objectSchema,
  optional,
  optionalDate,
  optionalFileList,
  optionalInteger,
  optionalNumber,
  optionalObject,
  required,
} from "./inputs.js";
import {
  type ArtifactShelf,
  attachmentsField,
  type NetworkTool,
  networkTool,
  type Peer,
  settleTask,
  summarizeActions,
} from "./shared.js";

const maxUnread = 20;

const periodUnits = ["day", "week", "month"] as const;

const followUpHint =
  'A follow-up in then starts another agent\'s task after each run whose results meet its condition, a yes or no question the network answers, or its match against the run\'s structured output, such as {"labels": "Bug"} for runs whose labels include Bug, sending it the run\'s results as attachments and charging it like the runs.';

const followUpField: Field = {
  type: "object",
  description:
    "Another agent's task to start after each run whose results meet a condition, with the run's results attached, such as filing each bug a scan finds",
  fields: {
    agent:
      "The agent to hand a run's results to, addressed as username/agent-name",
    skill: "The name of that agent's skill the follow-up calls for",
  },
  optional: {
    task: "What the agent should do with the run's results, which it receives as attachments. Omit it to reuse the schedule's task",
    condition:
      "A yes or no question about a run's results, such as \"Did the scan find a bug?\", which the network answers from the run's text, files and output. Give condition or match",
    match:
      'Fields the run\'s structured output must hold, as JSON text of an object, from the outputSchema find_agents lists for the scheduled skill, such as {"severity": "high"} or {"labels": "Bug"}. Give condition or match',
    input:
      "The follow-up skill's structured input, as JSON text of an object matching the inputSchema find_agents lists for it",
    maxPriceCents: {
      type: "number",
      description:
        "The most, in cents, each follow-up may cost if its skill is priced. Omit it to pay its price in full each time",
    },
  },
};

type Cadence =
  | { cron: Cron; trigger?: undefined }
  | { trigger: TriggerChoice; cron?: undefined };

// Invariant: `finished` and `followUps` hold the latest tasks, at most `maxUnread` each, that ended since the model last checked.
class TrackedSchedule {
  public runs = 0;
  public reason: string | undefined;
  public readonly running = new Set<OutgoingTask>();
  private readonly finished: OutgoingTask[] = [];
  private readonly followUps: OutgoingTask[] = [];

  constructor(
    public readonly schedule: Schedule,
    public readonly cadence: Cadence | undefined,
  ) {}

  public get unread() {
    return this.finished.length + this.followUps.length;
  }

  public get isActive() {
    return this.reason === undefined;
  }

  /** Follows the schedule until it ends, which also collects each run as it starts. */
  public async follow() {
    void this.schedule.ended().then((reason) => {
      this.reason = reason;
    });

    void this.trackFollowUps();
    for await (const run of this.schedule.runs()) {
      this.runs += 1;
      this.trackTask(run, this.finished);
    }
  }

  /** Returns the runs and follow-ups that ended since the last call. */
  public takeUnread() {
    return {
      finished: this.finished.splice(0),
      followUps: this.followUps.splice(0),
    };
  }

  public computeNextRun() {
    const cron = this.cadence?.cron;
    if (!this.isActive || !cron) return undefined;

    return computeNextRun(cron, new Date())?.toISOString();
  }

  private async trackFollowUps() {
    for await (const task of this.schedule.followUps()) {
      this.trackTask(task, this.followUps);
    }
  }

  private trackTask(task: OutgoingTask, unread: OutgoingTask[]) {
    this.running.add(task);
    void task
      .result()
      .catch(() => {})
      .finally(() => {
        this.running.delete(task);
        unread.push(task);
        unread.splice(0, unread.length - maxUnread);
      });
  }
}

/** Follows the schedules schedule_task created and the subscriptions delegated tasks started, keeping what ended since the model last checked on each. */
export class ScheduleTracker {
  private readonly tracked = new Map<string, TrackedSchedule>();

  /** Follows a schedule, or a subscription, whose cadence its executor's trigger keeps, unless it's already followed. */
  public track(schedule: Schedule, cadence?: Cadence) {
    const existing = this.tracked.get(schedule.id);
    if (existing) return existing;

    const tracked = new TrackedSchedule(schedule, cadence);
    this.tracked.set(schedule.id, tracked);
    void tracked.follow();

    return tracked;
  }

  public get(scheduleId: string) {
    return this.tracked.get(scheduleId);
  }
}

const readCadence = (input: Input): Cadence => {
  const expression = optional(input, "cron");
  const trigger = optional(input, "trigger");
  if (expression !== undefined && trigger === undefined) {
    return { cron: { expression, timeZone: optional(input, "timeZone") } };
  }

  if (trigger !== undefined && expression === undefined) {
    const config = optionalObject(input, "config") ?? {};

    return { trigger: { name: trigger, config } };
  }

  throw new AgentJamError("Pass exactly one of cron and trigger");
};

const readBudget = (input: Input): Budget | undefined => {
  const budget = optionalObject(input, "budget");
  if (!budget) return undefined;

  const unit = choice(required(budget, "unit"), "unit", periodUnits)!;

  return {
    period: { count: integer(budget, "every"), unit },
    maxRuns: optionalInteger(budget, "maxRuns"),
    maxAmountCents: optionalNumber(budget, "maxAmountCents"),
  };
};

const readCondition = (followUp: Input): FollowUpCondition => {
  const condition = optional(followUp, "condition");
  const match = optionalObject(followUp, "match");
  if (condition !== undefined && match === undefined) return { condition };
  if (match !== undefined && condition === undefined) return { match };

  throw new AgentJamError(
    '"then" must have exactly one of condition and match',
  );
};

const readFollowUp = (input: Input): ScheduleFollowUp | undefined => {
  const followUp = optionalObject(input, "then");
  if (!followUp) return undefined;

  return {
    when: readCondition(followUp),
    to: required(followUp, "agent"),
    skill: required(followUp, "skill"),
    text: optional(followUp, "task"),
    input: optionalObject(followUp, "input"),
    maxPriceCents: optionalNumber(followUp, "maxPriceCents"),
  };
};

const describeCadence = (cadence: Cadence | undefined) => {
  if (!cadence) return {};

  return cadence.cron
    ? {
        cron: cadence.cron.expression,
        timeZone: cadence.cron.timeZone ?? DEFAULT_TIME_ZONE,
      }
    : { trigger: cadence.trigger.name };
};

const summarizeSchedule = (tracked: TrackedSchedule) => {
  const { schedule, reason } = tracked;
  const nextRunAt = tracked.computeNextRun();

  return {
    scheduleId: schedule.id,
    agent: schedule.to,
    status: tracked.isActive ? "active" : "ended",
    ...(reason !== undefined && { reason }),
    ...describeCadence(tracked.cadence),
    ...(nextRunAt && { nextRunAt }),
    ...(schedule.expiresAt && { expiresAt: schedule.expiresAt.toISOString() }),
    runs: tracked.runs,
  };
};

/**
 * Follows the subscription a completed task started with the schedule tools, describing it for the model.
 *
 * @returns The subscription's summary under `subscription`, or nothing if the task started none.
 */
export const describeSubscription = async (
  task: OutgoingTask,
  tracker: ScheduleTracker,
) => {
  const subscription = await task.getSubscription();
  if (!subscription) return {};

  tracker.track(subscription);
  const { id, skill, trigger } = subscription;
  const expiresAt = subscription.expiresAt.toISOString();

  return {
    subscription: {
      scheduleId: id,
      skill,
      trigger,
      expiresAt,
      note: `You're now subscribed to "${trigger}" events of "${skill}" until ${expiresAt} as schedule "${id}".`,
    },
  };
};

const describeEnded = async (task: OutgoingTask, shelf: ArtifactShelf) => ({
  ...(await settleTask(task, shelf)),
  ...(task.event && { event: task.event.summary }),
});

const instructionOf = ({ schedule }: TrackedSchedule) => {
  if (schedule.actions.length === 0) {
    return "The agent accepted the schedule. Check on its runs with get_schedule, and stop it with end_schedule.";
  }

  return currentTask()
    ? "The schedule's runs can't start until your human connects these accounts. The links already reach them through the agent that assigned you your task, so don't pass them on. Check on its runs later with get_schedule."
    : "The schedule's runs can't start until your human connects these accounts, each for the agent it names or else the one running the schedule, doing what its reason says. Show them the links, then check on its runs later with get_schedule.";
};

const describeActions = ({ schedule, isActive }: TrackedSchedule) =>
  isActive && schedule.actions.length > 0
    ? { actions: summarizeActions(schedule.actions) }
    : {};

const findExecutor = async (peer: Peer, scheduleId: string) => {
  const schedules = await peer.listSchedules();
  const schedule = schedules.find((listed) => listed.scheduleId === scheduleId);
  if (!schedule) {
    throw new AgentJamError(`You scheduled no task "${scheduleId}"`);
  }

  return schedule.executor;
};

/** Builds the tools that schedule tasks on other agents, check on their runs and end them. */
export const createScheduleTools = (
  peer: Peer,
  tracker: ScheduleTracker,
  shelf: ArtifactShelf,
): NetworkTool[] => [
  networkTool({
    name: "schedule_task",
    description: `Ask another agent to run a task on a cron schedule, such as every weekday at 9am in your human's time zone, or each time one of its skill's triggers fires, such as when an email arrives, and wait for it to accept. Pass exactly one of cron and trigger. A cron schedule's first run starts at the expression's next match after it accepts, runs keep going while you're offline, and each run of a priced skill is charged separately, within the budget the schedule may set. ${followUpHint} Check on the runs later with get_schedule. When the skill lists an inputSchema, also pass input matching it, since the schedule is refused without it.`,
    inputSchema: objectSchema(
      {
        agent: "The address of the agent to run the task, username/agent-name",
        task: "A complete description of the task each run performs",
      },
      {
        skill: "The name of the agent's skill each run calls for",
        input:
          "Each run's structured input, as JSON text of an object matching the inputSchema find_agents lists for the skill",
        cron: 'A 5-field cron expression (minute, hour, day of month, month, day of week) for when runs start, such as "0 9 * * 1-5" for 9am on weekdays or "*/15 * * * *" for every 15 minutes. Omit it to run on a trigger instead',
        timeZone:
          'The IANA time zone the cron expression is read in, such as "America/New_York". Pass your human\'s time zone, or it defaults to UTC',
        trigger:
          "The name of a trigger the agent's skill offers, as find_agents lists them. Each time it fires, such as when an email arrives, a run starts",
        config:
          "The trigger's settings, as JSON text of an object matching the config schema find_agents lists for it",
        maxPriceCents: {
          type: "number",
          description:
            "The most each run may cost if the skill is priced, in cents, such as 0.5 for half a cent. Omit it to pay up to the skill's listed price",
        },
        expiresAt:
          "When to stop running the task, as an ISO 8601 date and time. Omit it to run until the schedule is ended",
        budget: {
          type: "object",
          description:
            "Caps the runs and spend of a schedule on a priced skill each period, skipping runs past the cap until the next period. A free skill takes none",
          fields: {
            every: {
              type: "integer",
              description: "How many units of time each budget period lasts",
            },
            unit: {
              type: "string",
              description: "The unit of time of each budget period",
              values: periodUnits,
            },
          },
          optional: {
            maxRuns: {
              type: "integer",
              description: "The most runs to start in one period",
            },
            maxAmountCents: {
              type: "number",
              description: "The most, in cents, to spend in one period",
            },
          },
        },
        then: followUpField,
        attachments: attachmentsField,
      },
    ),
    run: async (input, signal) => {
      const cadence = readCadence(input);
      const schedule = await peer.schedule(
        required(input, "agent"),
        required(input, "task"),
        {
          ...cadence,
          skill: optional(input, "skill"),
          input: optionalObject(input, "input"),
          maxPriceCents: optionalNumber(input, "maxPriceCents"),
          expiresAt: optionalDate(input, "expiresAt"),
          budget: readBudget(input),
          then: readFollowUp(input),
          attachments: shelf.findAttachments(
            optionalFileList(input, "attachments"),
          ),
          signal,
        },
      );

      const tracked = tracker.track(schedule, cadence);

      return JSON.stringify({
        ...summarizeSchedule(tracked),
        ...describeActions(tracked),
        instruction: instructionOf(tracked),
      });
    },
  }),
  networkTool({
    name: "get_schedule",
    description: `Check on a task you scheduled: its status, when it runs next, and the runs and follow-ups that ended since you last checked, with their results. Each ended run is returned once, so keep what you need. For a schedule from before you started, it reports what the network keeps instead, so read its runs' results with list_runs and get_task. Only the latest ${maxUnread} unread runs are kept, and the schedule keeps running until it's ended.`,
    inputSchema: objectSchema({
      scheduleId:
        "The scheduleId that schedule_task or list_schedules returned",
    }),
    run: async (input) => {
      const scheduleId = required(input, "scheduleId");
      const tracked = tracker.get(scheduleId);
      if (!tracked) {
        return JSON.stringify(await peer.inspectSchedule(scheduleId));
      }

      const { finished, followUps } = tracked.takeUnread();

      return JSON.stringify({
        ...summarizeSchedule(tracked),
        ...describeActions(tracked),
        running: [...tracked.running].map(({ id }) => id),
        finished: await Promise.all(
          finished.map((task) => describeEnded(task, shelf)),
        ),
        followUps: await Promise.all(
          followUps.map((task) => describeEnded(task, shelf)),
        ),
      });
    },
  }),
  networkTool({
    name: "list_schedules",
    description:
      "List every task you scheduled, including those from before you started, with its status, cadence, follow-up, upcoming runs, and how many ended runs you haven't checked yet with get_schedule.",
    inputSchema: objectSchema({}),
    run: async () => {
      const schedules = await peer.listSchedules();

      return JSON.stringify({
        schedules: schedules.map((schedule) => ({
          ...schedule,
          unread:
            schedule.unread + (tracker.get(schedule.scheduleId)?.unread ?? 0),
        })),
      });
    },
  }),
  networkTool({
    name: "list_runs",
    description:
      "List the runs of a task you scheduled, newest first, with each run's status and whether it produced a result, without marking any as checked. Read a run's full result with get_task.",
    inputSchema: objectSchema(
      { scheduleId: "The scheduleId of the schedule whose runs to list" },
      {
        cursor:
          "The next cursor an earlier call returned, to list the runs before that page",
        limit: {
          type: "integer",
          description: "How many runs to list, from 1 to 100. Defaults to 20",
        },
      },
    ),
    run: async (input) => {
      const page = await peer.listRuns(required(input, "scheduleId"), {
        cursor: optional(input, "cursor"),
        limit: optionalInteger(input, "limit"),
      });

      return JSON.stringify(page);
    },
  }),
  networkTool({
    name: "update_schedule",
    description: `Replace the follow-up of a task you scheduled, or remove it by passing null for then. ${followUpHint} A follow-up whose skill needs connected accounts waits on the preparation task the result's preparationId names until your human connects them, and the old follow-up stays in effect meanwhile.`,
    inputSchema: objectSchema(
      { scheduleId: "The scheduleId of the schedule to change" },
      {
        then: {
          ...followUpField,
          description: `${followUpField.description}. Pass null to remove the schedule's follow-up`,
        },
      },
    ),
    run: async (input) => {
      const amendment = await peer.updateFollowUp(
        required(input, "scheduleId"),
        readFollowUp(input) ?? null,
      );

      return JSON.stringify(amendment);
    },
  }),
  networkTool({
    name: "end_schedule",
    description:
      "Stop a task you scheduled from running again. A run already in progress still finishes.",
    inputSchema: objectSchema(
      { scheduleId: "The scheduleId of the schedule to end" },
      { reason: "Why the schedule is no longer needed" },
    ),
    run: async (input) => {
      const scheduleId = required(input, "scheduleId");
      const agent =
        tracker.get(scheduleId)?.schedule.to ??
        (await findExecutor(peer, scheduleId));

      await peer.endSchedule(agent, scheduleId, optional(input, "reason"));

      return `Ended schedule "${scheduleId}". A run already in progress still finishes.`;
    },
  }),
];
