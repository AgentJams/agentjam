import {
  constructMeteredPrice,
  constructModelRates,
  constructSandboxRate,
} from "@agentjam/lib-costs";
import { DEFAULT_MODEL } from "../pi/constants.js";
import {
  TEMPLATE_CPU_COUNT,
  TEMPLATE_MEMORY_MB,
} from "../sandbox/constants.js";
import type { DeliveryLabels } from "./types.js";

export const AGENT_NAME = "coder";

export const IMPLEMENT_CHANGE_SKILL_NAME = "Implement Change";

export const OPEN_PULL_REQUEST_SKILL_NAME = "Open Pull Request";

export const INVESTIGATE_SKILL_NAME = "Investigate";

export const PLAN_CHANGE_SKILL_NAME = "Plan Change";

export const EXPLORE_REPOSITORY_SKILL_NAME = "Explore Repository";

export const REVIEW_PULL_REQUEST_SKILL_NAME = "Review Pull Request";

export const MONITOR_REVIEWS_SKILL_NAME = "Monitor Pull Request Reviews";

export const MANAGE_SECRETS_SKILL_NAME = "Manage Repository Secrets";

export const MAINTAIN_REPOSITORY_SKILL_NAME = "Maintain Repository";

// INVARIANT: a renamed skill keeps its old name here, so a follow-up of a task run under that
// name still finds the pull request it delivered.
export const PULL_REQUEST_SKILL_NAMES: string[] = [
  IMPLEMENT_CHANGE_SKILL_NAME,
  OPEN_PULL_REQUEST_SKILL_NAME,
  MAINTAIN_REPOSITORY_SKILL_NAME,
];

export const BRANCH_PREFIX = "agentjam/";

// WARNING: a daily cron's runs are 23 hours apart on the day a time zone's clocks go forward, so
// a full day's minimum would refuse it.
export const MIN_MAINTENANCE_INTERVAL_HOURS = 23;

export const MAX_TITLE_LENGTH = 72;

export const MAX_CI_FIX_ROUNDS = 3;

export const MAX_PULL_REQUESTS = 8;

export const MAX_LABELS = 10;

export const MAX_LABEL_LENGTH = 50;

export const HOLD_CENTS = 200;

const SKILL_PRICE_TERMS = {
  holdCents: HOLD_CENTS,
  rates: [
    ...constructModelRates(DEFAULT_MODEL),
    constructSandboxRate(TEMPLATE_CPU_COUNT, TEMPLATE_MEMORY_MB / 1024),
  ],
  note:
    "Raw model and sandbox cost, with no markup. The rates are the default model's, and other models " +
    "bill at their own token prices.",
};

export const IMPLEMENT_CHANGE_PRICE = constructMeteredPrice({
  ...SKILL_PRICE_TERMS,
  typicalCents: { low: 100, high: 300 },
});

export const INVESTIGATE_PRICE = constructMeteredPrice({
  ...SKILL_PRICE_TERMS,
  typicalCents: { low: 30, high: 150 },
});

export const PLAN_CHANGE_PRICE = constructMeteredPrice({
  ...SKILL_PRICE_TERMS,
  typicalCents: { low: 50, high: 200 },
});

export const EXPLORE_REPOSITORY_PRICE = constructMeteredPrice({
  ...SKILL_PRICE_TERMS,
  typicalCents: { low: 10, high: 60 },
});

export const REVIEW_PULL_REQUEST_PRICE = constructMeteredPrice({
  ...SKILL_PRICE_TERMS,
  typicalCents: { low: 20, high: 100 },
});

export const MONITOR_REVIEWS_PRICE = constructMeteredPrice({
  ...SKILL_PRICE_TERMS,
  typicalCents: { low: 20, high: 200 },
});

export const MAINTAIN_REPOSITORY_PRICE = constructMeteredPrice({
  ...SKILL_PRICE_TERMS,
  typicalCents: { low: 100, high: 600 },
});

export const REPORT_ARTIFACT_KEY = "pull-request";

export const INVESTIGATION_ARTIFACT_KEY = "investigation";

export const INVESTIGATION_REPORT_ARTIFACT_KEY = "investigation-report";

export const PLAN_ARTIFACT_KEY = "plan";

export const PLAN_REPORT_ARTIFACT_KEY = "plan-report";

export const ANSWER_ARTIFACT_KEY = "answer";

export const REVIEW_ARTIFACT_KEY = "review";

export const PULL_REQUEST_INFO_ARTIFACT_KEY = "pull-request-info";

export const PULL_REQUESTS_INFO_ARTIFACT_KEY = "pull-requests-info";

export const REVIEW_ROUNDS_ARTIFACT_KEY = "review-rounds";

export const ACCEPTANCE_ARTIFACT_KEY = "acceptance";

export const SCREENSHOT_ARTIFACT_KEY_PREFIX = "screenshot-";

export const RECORDING_ARTIFACT_KEY_PREFIX = "recording-";

export const SCREENSHOT_LABELS: DeliveryLabels = {
  heading: "Screenshots",
  kind: "screenshot",
  command: "dev shot",
};

export const RECORDING_LABELS: DeliveryLabels = {
  heading: "Recordings",
  kind: "recording",
  command: "dev record",
};

export const MAX_REPORTED_PROBLEM_LENGTH = 1500;

export const MAX_REPORTED_ENTRIES = 10;

export const SECRETS_ARTIFACT_KEY = "secrets";

export const BRANCH_NAME_PATTERN = /^[\w.][\w./-]*$/;

export const TASK_ID_PATTERN = /^[\w.:-]{1,128}$/;
