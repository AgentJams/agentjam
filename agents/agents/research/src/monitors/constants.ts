import type { Budget } from "@agentjam/lib-harness";

export const MONITOR_REPORT_NAME = "monitor-report.json";
export const MONITOR_STATE_NAME = "monitor-state.json";
export const MONITOR_STATE_VERSION = 1;

// INVARIANT: a later run finds the extractor and the state by these names among its schedule's
// previous run's artifacts, where files are kept whole, unlike text, which a recap cuts short.
export const EXTRACTOR_FILE = "extract.py";
export const EXTRACTOR_TYPE = "text/x-python";
export const VALUES_FILE = "values.json";
export const RECHECK_FILE = "values-again.json";

export const MAX_MONITORED_URLS = 10;
export const MAX_INFO_LENGTH = 2_000;
export const MAX_STATE_BYTES = 4 * 1024 * 1024;
export const MAX_KEPT_RUNS = 10;
export const MONITOR_STEPS_PER_PAGE = 6;
export const EXTRACTOR_STEPS = 8;
export const MAX_EXTRACTOR_REFUSALS = 3;
export const MAX_SUMMARY_DRAFTS = 2;
export const SUMMARY_NOUN = "report";
export const EXTRACT_TIMEOUT_MS = 2 * 60_000;
export const MIN_MONITOR_INTERVAL_MINUTES = 5;

// WARNING: on gpt-6-luna a run must cost less than the 50 cents the skill holds up front
// (`MONITOR_MIN_AUTHORIZED_CENTS`), so a requester who authorized no more is never asked for more. The
// model may spend 30, and the sandbox costs under half a cent a minute, which with the skill's markup
// stays under the hold. On a dearer model the 30 scales with its prices, and the relay grows the hold.
export const MONITOR_BUDGET: Budget = {
  targetMs: 3 * 60_000,
  ceilingMs: 8 * 60_000,
  maxCents: 30,
  pricedAt: "gpt-6-luna",
};
