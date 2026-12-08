import type { TriggerLimit, TriggerName } from "./types.js";

export const ISSUE_LABELED_TRIGGER_NAME = "issue_labeled";

export const CI_FAILED_TRIGGER_NAME = "ci_failed";

export const TRIGGER_NAMES = [
  ISSUE_LABELED_TRIGGER_NAME,
  CI_FAILED_TRIGGER_NAME,
] as const;

export const HOUR_MS = 60 * 60 * 1000;

export const DAY_MS = 24 * HOUR_MS;

// INVARIANT: every run a trigger starts counts against its principal's limit on the repository,
// whichever schedule fired it, so neither a flapping CI nor a burst of labels starts a task each.
export const TRIGGER_LIMITS: Record<TriggerName, TriggerLimit> = {
  [ISSUE_LABELED_TRIGGER_NAME]: {
    perHour: 5,
    perDay: 20,
    subjectCooldownMs: HOUR_MS,
  },
  [CI_FAILED_TRIGGER_NAME]: {
    perHour: 1,
    perDay: 4,
    subjectCooldownMs: DAY_MS,
  },
};

export const FIRING_TTL_SECONDS = 2 * 24 * 60 * 60;

export const MAX_LABEL_LENGTH = 50;

export const LABELED_ISSUE_KEY_PREFIX = "coder:issue_labeled";

export const MIN_POLL_INTERVAL_MINUTES = 1;

export const MAX_POLL_INTERVAL_MINUTES = 60;

export const CI_POLL_INTERVAL_MINUTES = 5;

export const SHORT_SHA_LENGTH = 7;
