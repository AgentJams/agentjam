export const FEATURE_BUILD_STATUSES = [
  "planning",
  "building",
  "reviewing",
  "built",
  "unmet",
  "stopped",
  "failed",
] as const;

export const DEFAULT_MAX_PULL_REQUESTS = 3;

export const MAX_PULL_REQUESTS = 8;

export const PLAN_ARTIFACT_KEY = "plan";

export const PLAN_FILE_NAME = "plan.md";

export const PULL_REQUESTS_ARTIFACT_KEY = "pull-requests";

export const PULL_REQUESTS_FILE_NAME = "pull-requests.md";

export const MAX_PLAN_NOTES_CHARS = 20_000;

export const LEDGER_MIME_TYPE = "application/json";

export const UNJUDGED_REASON = "It was not judged.";
