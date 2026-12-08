import type { Budget } from "@agentjam/lib-harness";

export const MAX_INSTRUCTIONS_LENGTH = 4_000;

export const MAX_LOGIN_NOTES_LENGTH = 1_000;

export const REPORT_FILE_NAME = "security-report.md";

export const SARIF_FILE_NAME = "security-report.sarif";

export const FINDINGS_FILE_NAME = "findings.json";

export const REPORT_COMMAND = "sec report";

export const FORCED_REPORT_COMMAND = "sec report --force";

export const REPORT_TIMEOUT_MS = 120_000;

export const CLOSING_TOOL = "finish";

// WARNING: these budgets replace a fixed count of steps. The step limit below is only a backstop
// against a director that loops, and a test is expected to end on its clock or its own finish.
export const FULL_TEST_BUDGET: Budget = {
  targetMs: 40 * 60_000,
  ceilingMs: 75 * 60_000,
  maxCents: 2_000,
  pricedAt: "gpt-6.2-sol",
};

export const MERGED_CHANGES_BUDGET: Budget = {
  targetMs: 20 * 60_000,
  ceilingMs: 45 * 60_000,
  maxCents: 1_000,
  pricedAt: "gpt-6.2-sol",
};

export const MAX_DIRECTOR_STEPS = 400;

export const MAX_DIRECTOR_NUDGES = 2;
