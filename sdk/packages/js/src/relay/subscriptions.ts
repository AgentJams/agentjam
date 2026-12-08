import { AgentJamError } from "../errors.js";
import { configProblem } from "../inputs.js";
import type { EnvelopeDraft } from "../protocol.js";
import { constructSubscriptionId } from "../subscriptions.js";
import type { AgentCard, Period, TriggerCard } from "../types.js";
import type { StartedSchedule } from "./schedules.js";

type Stamped = EnvelopeDraft & { from: string };

type Draft<Type extends Stamped["type"]> = Extract<Stamped, { type: Type }>;

type ProposedTask = {
  skill: string | undefined;
  principal: string | undefined;
  isPreparation: boolean;
  isOptedOut: boolean;
};

/** A subscription a completed task starts, along with that task's id. */
export type StartedSubscription = StartedSchedule & { taskId: string };

/** A completion as the requester receives it, and the subscription it starts, if any. */
export type Completion = {
  completion: Draft<"task.complete">;
  started?: StartedSubscription | undefined;
};

const keyOf = (requester: string, id: string) => `${requester}/${id}`;

const daysPerUnit = { day: 1, week: 7 } as const;

/** Adds a subscription's `expiresAfter` to when its task completed, overflowing a month's end like `Date` does. */
export const computeExpiry = ({ count, unit }: Period, from: Date) => {
  const expiry = new Date(from);
  if (unit === "month") {
    expiry.setUTCMonth(expiry.getUTCMonth() + count);
  } else {
    expiry.setUTCDate(expiry.getUTCDate() + count * daysPerUnit[unit]);
  }

  return expiry;
};

/** Describes the runs of a subscription by the trigger events they report. */
const constructScheduleText = (
  taskId: string,
  name: string,
  trigger: TriggerCard | undefined,
) => {
  const text = `Report each "${name}" event of the subscription task "${taskId}" started`;

  return trigger?.description ? `${text}: ${trigger.description}` : text;
};

/** Starts the subscriptions that the skills of one-off tasks proposed through a `MemoryRelay` declare once they complete. */
export class SubscriptionBook {
  private readonly tasks = new Map<string, ProposedTask>();

  /** Records a one-off proposal, whose completion may start a subscription. */
  public propose({
    from,
    id,
    cron,
    trigger,
    skill,
    principal,
    prepare,
    subscribe,
  }: Draft<"task.propose">) {
    if (cron || trigger) return;

    this.tasks.set(keyOf(from, id), {
      skill,
      principal,
      isPreparation: prepare === true,
      isOptedOut: subscribe === false,
    });
  }

  /**
   * Checks a completion against the `subscribes` of its task's skill on the executor's `card`, swapping the executor's
   * config for the subscription it starts.
   *
   * @throws {AgentJamError} If a task that must start a subscription leaves it out, or one that can't starts one.
   */
  public complete(
    envelope: Draft<"task.complete">,
    card: AgentCard,
  ): Completion {
    const { subscription, ...completion } = envelope;
    const { from, to, taskId } = envelope;
    const key = keyOf(to, taskId);
    const task = this.tasks.get(key);
    const subscribes = task?.isPreparation
      ? undefined
      : card.skills.find(({ name }) => name === task?.skill)?.subscribes;

    if (!task || !subscribes) {
      if (subscription) {
        throw new AgentJamError(
          `Task "${taskId}" can't start a subscription, since only a one-off task of a skill with subscribes can`,
        );
      }

      return { completion };
    }

    if (task.isOptedOut || (!subscription && subscribes.optional)) {
      this.tasks.delete(key);

      return { completion };
    }

    if (subscription?.config === undefined) {
      throw new AgentJamError(
        `The "${task.skill}" skill subscribes its requester, so task "${taskId}" must complete with a subscription`,
      );
    }

    const trigger = card.skills
      .find(({ name }) => name === subscribes.skill)
      ?.triggers?.find(({ name }) => name === subscribes.trigger);
    const problem = trigger && configProblem(trigger, subscription.config);
    if (problem) throw new AgentJamError(problem);

    this.tasks.delete(key);

    const started: StartedSubscription = {
      taskId,
      id: constructSubscriptionId(taskId),
      requester: to,
      executor: from,
      principal: task.principal,
      text: constructScheduleText(taskId, subscribes.trigger, trigger),
      skill: subscribes.skill,
      trigger: { name: subscribes.trigger, config: subscription.config },
      expiresAt: computeExpiry(subscribes.expiresAfter, new Date()),
    };
    const { id: scheduleId, expiresAt } = started;

    return {
      completion: {
        ...completion,
        subscription: {
          scheduleId,
          skill: subscribes.skill,
          trigger: subscribes.trigger,
          expiresAt: expiresAt.toISOString(),
        },
      },
      started,
    };
  }
}
