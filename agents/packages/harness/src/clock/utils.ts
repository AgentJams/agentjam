import { computeUsageCostCents, priceRatio } from "@agentjam/lib-costs";
import type { LanguageModel, LanguageModelUsage } from "ai";
import {
  OVERSPEND_GRACE_CENTS,
  OVERSPEND_GRACE_PRICED_AT,
  OVERTIME_GRACE_MS,
} from "./constants.js";
import type {
  BilledTask,
  Budget,
  Clock,
  ModelBudget,
  StepCount,
} from "./types.js";

export const budgetFor = (
  { pricedAt, maxCents, ...times }: Budget,
  model: LanguageModel,
): ModelBudget => ({
  ...times,
  maxCents: maxCents * priceRatio(model, pricedAt),
  graceCents:
    OVERSPEND_GRACE_CENTS * priceRatio(model, OVERSPEND_GRACE_PRICED_AT),
});

export const startClock = (
  budget: Budget,
  model: LanguageModel,
  startedAt = Date.now(),
): Clock => ({
  startedAt,
  pausedMs: 0,
  spentCents: 0,
  ...budgetFor(budget, model),
});

export const spend = (
  model: LanguageModel,
  usage: LanguageModelUsage,
  task: BilledTask,
  clock: Clock | undefined,
) => {
  const costCents = computeUsageCostCents(model, usage);

  task.incrementCost(costCents);

  if (clock !== undefined) clock.spentCents += costCents;
};

export const elapsedMs = ({ startedAt, pausedMs }: Clock) =>
  Date.now() - startedAt - pausedMs;

export const timeIsUp = (clock: Clock) =>
  elapsedMs(clock) >= clock.ceilingMs || clock.spentCents >= clock.maxCents;

export const isOverdue = (clock: Clock) =>
  elapsedMs(clock) >= clock.ceilingMs + OVERTIME_GRACE_MS ||
  clock.spentCents >= clock.maxCents + clock.graceCents;

const minutes = (ms: number) => {
  const seconds = Math.max(0, Math.round(ms / 1000));

  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

export const clockNote = (clock: Clock, { used, max }: StepCount) => {
  const elapsed = elapsedMs(clock);

  const standing = timeIsUp(clock)
    ? "time is up"
    : elapsed >= clock.targetMs
      ? "past the target, wrap up"
      : `target ${minutes(clock.targetMs)}`;

  return `[${minutes(elapsed)} used, ${standing}, ceiling ${minutes(clock.ceilingMs)}; step ${used} of ${max}]`;
};
