import type { Budget, DraftOutput } from "@agentjam/lib-harness";
import { MAX_LOG_LIMIT } from "../logs/constants.js";

export const DEFAULT_LOOKBACK_MS = 60 * 60 * 1000;

export const DEFAULT_ALERTS_LOOKBACK_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_DEPLOYS_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

// INVARIANT: these are the paths `obs` reads, relative to the sandbox's case directory, as template/obs/common.py has them.
export const EVIDENCE_DIR = "evidence";

export const PROBLEM_FILE = `${EVIDENCE_DIR}/problem.md`;

export const LOGS_DIR = `${EVIDENCE_DIR}/logs`;

export const METRICS_DIR = `${EVIDENCE_DIR}/metrics`;

export const ALERTS_FILE = `${EVIDENCE_DIR}/alerts.json`;

export const DEPLOYS_FILE = `${EVIDENCE_DIR}/deploys.json`;

export const SENTRY_EVENTS_FILE = `${EVIDENCE_DIR}/sentry/events.jsonl`;

export const HYPOTHESES_FILE = `${EVIDENCE_DIR}/hypotheses.json`;

export const QUERY_RESULTS_DIR = `${EVIDENCE_DIR}/queries`;

export const SUMMARY_FILE = `${EVIDENCE_DIR}/summary.md`;

export const EVIDENCE_ARCHIVE_NAME = "evidence.zip";

export const EVIDENCE_ARCHIVE_MIME_TYPE = "application/zip";

// INVARIANT: an attachment may be 100 MiB, so an archive under this always fits on a coder task.
export const MAX_EVIDENCE_ARCHIVE_BYTES = 50 * 1024 * 1024;

export const LOG_PAGE_SIZE = MAX_LOG_LIMIT;

export const MAX_LOG_PAGES = 100;

export const MAX_FILE_NAME_CHARS = 48;

export const SAMPLE_ROWS = 3;

export const MAX_SAMPLE_CHARS = 400;

export const MAX_LISTED_SERIES = 20;

export const LOG_SCHEMA =
  "One JSON object per line, oldest first: timestamp (ISO 8601), level, service, message, traceId, id, attributes (object)";

export const METRIC_SCHEMA =
  "CSV with the header timestamp,series,value: timestamp is ISO 8601, series names one line of the chart, value is a number";

export const ALERTS_SCHEMA =
  "A JSON array, oldest first: id, provider, ruleId, title, status (firing or resolved), severity, message, changedAt (ISO 8601), url, labels (object), query";

export const SENTRY_EVENTS_SCHEMA =
  "One JSON object per line, oldest first: id, timestamp (ISO 8601), title, message, release, environment, platform, culprit, tags (object)";

export const DEPLOYS_SCHEMA =
  "A JSON array, oldest first: version, deployedAt (ISO 8601), environment, url, source";

// INVARIANT: an investigation should finish by the target and is stopped at the ceiling or once its
// models cost the most they may, whichever comes first. The step backstop only catches a loop that
// spends neither time nor money, so it is never the limit a working investigation reaches.
export const EVIDENCE_BUDGET: Budget = {
  targetMs: 8 * 60_000,
  ceilingMs: 15 * 60_000,
  maxCents: 150,
  pricedAt: "gpt-6-luna",
};

export const DIRECTOR_STEP_BACKSTOP = 150;

export const MAX_DIRECTOR_NUDGES = 2;

export const MAX_FINISH_REFUSALS = 3;

export const QUERY_TIMEOUT_MS = 2 * 60_000;

export const ARCHIVE_TIMEOUT_MS = 2 * 60_000;

export const MAX_QUERY_OUTPUT_CHARS = 4_000;

// INVARIANT: a coder task's text carries only the findings, in a few hundred words, and the output
// of the one query behind the root cause. Everything else reaches the coder as files in evidence.zip.
export const MAX_SUMMARY_CHARS = 4_000;

export const MAX_SHOWN_OUTPUT_CHARS = 1_500;

export const MAX_HYPOTHESES = 12;

// INVARIANT: the blind reviewer is shown a hypothesis's statement and what its query printed, cut
// to this length, and nothing else: not the query, the model's own reading of it, or the problem.
export const MAX_REVIEWED_OUTPUT_CHARS = 2_000;

export const MAX_REVIEW_DRAFTS = 2;

export const REVIEW_OUTPUT: DraftOutput = "json";

export const HYPOTHESIS_STATUSES = [
  "supported",
  "refuted",
  "untested",
] as const;

export const FINISH_TOOL_NAME = "finish";

export const INVESTIGATION_LOOP = "investigation";
