import type { LogProvider } from "../logs/types.js";

export const DEPLOYS_REPORT_NAME = "deploys.md";

export const DEPLOYS_REPORT_KEY = "deploys";

export const MINUTE_MS = 60_000;

export const DEFAULT_WINDOW_MINUTES = 30;

export const MIN_WINDOW_MINUTES = 5;

export const MAX_WINDOW_MINUTES = 24 * 60;

export const DEFAULT_REGRESSION_FACTOR = 2;

export const DEFAULT_MIN_ERRORS = 10;

// INVARIANT: a schedule's first run judges only deploys of the last day, so it doesn't work
// through a repository's whole history.
export const FIRST_RUN_LOOKBACK_MS = 24 * 60 * MINUTE_MS;

// INVARIANT: one run judges at most this many deploys and investigates at most one regression,
// which is at most one Investigate task and one revert pull request, and the next run carries on
// from the deploy it stopped at.
export const MAX_JUDGED_DEPLOYS = 10;

// INVARIANT: a deploy whose errors couldn't be counted is tried again by later runs for this long
// after it, so a provider's outage doesn't let a regression pass unjudged, and is passed over
// after that, so a count that never works doesn't hold the watch at one deploy.
export const UNCOUNTED_RETRY_MS = 6 * 60 * MINUTE_MS;

// INVARIANT: each page is one Search Logs task, and a window is counted with at most this many.
export const MAX_COUNT_LOG_PAGES = 5;

export const DEFAULT_ERROR_QUERIES: Record<LogProvider, string> = {
  splunk: "error",
  posthog: "error",
  datadog: "status:error",
};

export const GITHUB_DEPLOYMENT_SUCCESS = "success";

// INVARIANT: a deployment is created before it runs, so one created up to this long before a
// time may have succeeded after it, and is still read.
export const DEPLOYMENT_LEAD_MS = 24 * 60 * MINUTE_MS;

export const SHORT_SHA_CHARS = 7;
