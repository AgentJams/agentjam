import type { SupportedModel } from "@agentjam/lib-models";

// INVARIANT: once time is up every toolbox tool only tells the model to hand its work in. A model
// loop that still hasn't this long past the ceiling, or this far over its cost, is stopped. The cost
// is a few steps at `OVERSPEND_GRACE_PRICED_AT`'s prices, and scales with a task's model as a budget does.
export const OVERTIME_GRACE_MS = 60_000;

export const OVERSPEND_GRACE_CENTS = 15;

export const OVERSPEND_GRACE_PRICED_AT: SupportedModel = "gpt-6-luna";
