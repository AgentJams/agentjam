import type { SandboxBudget } from "../sandbox/types.js";

export const BUNDLE_FILE_NAME = "retest-bundle.json";

export const BUNDLE_VERSION = 1;

export const BUNDLE_COMMAND = `sec bundle --out ${BUNDLE_FILE_NAME}`;

export const BUNDLE_TIMEOUT_MS = 60_000;

export const MAX_BUNDLE_BYTES = 5 * 1024 * 1024;

export const RETEST_COMMAND = `sec retest --bundle ${BUNDLE_FILE_NAME}`;

export const RETEST_FILE_NAME = "retest.json";

export const RETEST_REPORT_NAME = "retest-report.md";

// INVARIANT: a retest runs no model, so the sandbox is all it costs, and holding its scripts to the
// ceiling holds its cost under `maxCents`. `tests/budgets.test.ts` checks the two agree.
export const RETEST_BUDGET: SandboxBudget = {
  targetMs: 5 * 60_000,
  ceilingMs: 20 * 60_000,
  maxCents: 25,
};
