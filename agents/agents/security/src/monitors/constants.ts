import type { SandboxBudget } from "../sandbox/types.js";

export const PREVIOUS_SNAPSHOT_FILE_NAME = "previous-snapshot.json";

export const SNAPSHOT_FILE_NAME = "surface-snapshot.json";

export const CHANGES_FILE_NAME = "surface-changes.json";

export const CHANGES_REPORT_NAME = "surface-changes.md";

export const MONITOR_COMMAND = "sec monitor";

// INVARIANT: a monitor run uses no model, so its sandbox's time is all it costs, and the time
// ceiling is what holds it under `maxCents`. `tests/budgets.test.ts` checks that it does.
export const MONITOR_BUDGET: SandboxBudget = {
  targetMs: 4 * 60_000,
  ceilingMs: 12 * 60_000,
  maxCents: 15,
};
