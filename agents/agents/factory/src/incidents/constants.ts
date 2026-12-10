import type { Confidence } from "../coder/types.js";
import type { IncidentStatus } from "./types.js";

export const INCIDENT_SOURCES = [
  "bug_report",
  "issue",
  "error",
  "alert",
  "deploy",
] as const;

export const INCIDENT_STATUSES = [
  "investigating",
  "dismissed",
  "unfixed",
  "fixing",
  "fixed",
  "verified",
  "recurred",
  "failed",
] as const;

export const DUPLICATE_CANDIDATE_STATUSES: IncidentStatus[] = [
  "investigating",
  "unfixed",
  "fixing",
  "fixed",
];

// INVARIANT: an alert that fires again after its investigation found no bug is counted on that incident,
// so a flapping alert rule is investigated once until it stays quiet for `ALERT_REPEAT_WINDOW_MS`.
export const ALERT_REPEAT_STATUSES: IncidentStatus[] = [
  ...DUPLICATE_CANDIDATE_STATUSES,
  "dismissed",
];

export const IN_PROGRESS_STATUSES: IncidentStatus[] = [
  "investigating",
  "fixing",
];

// INVARIANT: a fix that held is `verified` and one the error came back after is `recurred`. Neither
// is a duplicate candidate, so the next report of the problem is investigated as a new incident.
export const RETRYABLE_STATUSES: IncidentStatus[] = ["failed", "recurred"];

export const INCIDENT_ID_PATTERN = /^[0-9a-f]{24}$/i;

export const MIN_FIX_CONFIDENCE: Confidence = "medium";

export const DUPLICATE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export const ALERT_REPEAT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export const STALE_AFTER_MS = 3 * 60 * 60 * 1000;

export const MAX_DUPLICATE_CANDIDATES = 20;

export const MAX_DEDUPE_EVIDENCE_CHARS = 8_000;

export const INVESTIGATION_REPORT_NAME = "investigation.md";

export const INVESTIGATION_REPORT_KEY = "investigation";

export const PULL_REQUEST_REPORT_NAME = "pull-request.md";

export const PULL_REQUEST_REPORT_KEY = "pull-request";
