import type { IncidentStatus } from "../incidents/types.js";

export const DIGEST_REPORT_NAME = "digest.md";

export const DIGEST_REPORT_KEY = "digest";

export const DIGEST_CHART_NAME = "incidents.png";

export const DIGEST_CHART_KEY = "digest-chart";

export const DIGEST_CHART_MIME_TYPE = "image/png";

export const DAY_MS = 24 * 60 * 60_000;

export const DEFAULT_DIGEST_DAYS = 7;

export const MAX_DIGEST_DAYS = 30;

// INVARIANT: a digest reads the incidents of this many days, which is what "recurring" looks back
// over, and is at least two periods of `MAX_DIGEST_DAYS`, so a trend always has its period before.
export const DIGEST_HISTORY_DAYS = 90;

export const NOISY_ALERT_REPORTS = 3;

// INVARIANT: an alert is noisy only while none of its incidents led to a fix, so these are the
// statuses every one of them has.
export const NO_FIX_STATUSES: IncidentStatus[] = [
  "dismissed",
  "unfixed",
  "failed",
];

export const MAX_STORED_GROUPS = 500;

export const DIGEST_METRIC_FILE = "evidence/metrics/incidents.csv";

export const DIGEST_CHART_FILE = "evidence/charts/incidents.png";

export const DIGEST_CHART_TITLE = "Incidents per day";

export const CHART_TIMEOUT_MS = 60_000;

export const MAX_CHART_FAILURE_CHARS = 300;

export const SHORT_FINGERPRINT_CHARS = 12;
