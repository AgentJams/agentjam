import type { SupportedModel } from "@agentjam/lib-models";
import type { IncomingTask } from "@agentjam/sdk";

/** The task a cost is billed to, which adds it to the task's running cost in fractions of a cent. */
export type BilledTask = Pick<IncomingTask, "incrementCost">;

/** How long a task has run and what it has cost, against what it may. */
export interface Clock {
  startedAt: number;
  pausedMs: number;
  targetMs: number;
  ceilingMs: number;
  spentCents: number;
  maxCents: number;
  /** How far past `maxCents` a model loop may spend before it is stopped. */
  graceCents: number;
}

export interface StepCount {
  used: number;
  max: number;
}

/**
 * The time a task should finish by, the time it must stop at, and the most it may spend on models,
 * at the prices of the model that cost was written for.
 */
export interface Budget {
  targetMs: number;
  ceilingMs: number;
  maxCents: number;
  /** The model whose prices `maxCents` is written at, which `budgetFor` scales it from to a task's model. */
  pricedAt: SupportedModel;
}

/** A budget scaled to the model a task runs on, which its clock counts against. */
export type ModelBudget = Pick<
  Clock,
  "targetMs" | "ceilingMs" | "maxCents" | "graceCents"
>;
