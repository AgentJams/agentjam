import type { Budget } from "@agentjam/lib-harness";

// INVARIANT: these match BRIEF, REPORT, RENDERED_REPORT and PACK in template/res, which read and write them.
export const BRIEF_FILE = "brief.md";
export const REPORT_FILE = "report.md";
export const RENDERED_REPORT_FILE = "out/report.md";
export const PROJECT_PACK_FILE = "out/research-project.zip";

// INVARIANT: this is the mark `res cite render` leaves where a citation didn't stand, UNVERIFIED in template/res/cite.py.
export const UNVERIFIED_MARK = "[citation not verified]";

// INVARIANT: these are the files `res export` makes from report.md, which go stale when the report changes.
export const REPORT_EXPORT = /^out\/report\.(pdf|docx|html)$/;

export const PROJECT_PACK_NAME = "research-project.zip";

export const PROJECT_PACK_TYPE = "application/zip";

export const EARLIER_REPORT_FILE = "earlier-report.md";

export const RUN_FILE = "log/run.json";

export const DIRECTOR_LOG_FILE = "log/director.json";

// WARNING: on gpt-6-luna a task must cost less than the 90 cents the skill holds up front
// (`DEEP_RESEARCH_MIN_AUTHORIZED_CENTS`), so a requester who authorized no more is never asked for more.
// Models may spend 55, the calls in flight when that is reached and the last review add a few, the
// task's searches cost at most 14 (`MAX_SEARCHES` at `SEARCH_CENTS`), and the sandbox costs under half
// a cent a minute, which with the skill's markup stays under the hold. Raise one only with the other.
// On a dearer model the 55 scales with its prices, and the relay grows the hold as the cost does.
export const RESEARCH_BUDGET: Budget = {
  targetMs: 10 * 60_000,
  ceilingMs: 20 * 60_000,
  maxCents: 55,
  pricedAt: "gpt-6-luna",
};

export const MAX_DIRECTOR_STEPS = 60;

export const MAX_DIRECTOR_NUDGES = 2;

export const MAX_FINISH_REFUSALS = 2;

export const MAX_LEDGER_ROWS = 8;

export const MAX_PLAN_DRAFTS = 3;

export const PLAN_NOUN = "plan";

export const MAX_DELIVERED_FILES = 6;

export const COMMAND_TIMEOUT_MS = 3 * 60_000;

export const TIME_UP = "Time is up. Call finish now with what you have.";

export const DEFAULT_FILE_TYPE = "application/octet-stream";

export const FILE_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  html: "text/html",
  csv: "text/csv",
  json: "application/json",
  md: "text/markdown",
  txt: "text/plain",
  png: "image/png",
  jpg: "image/jpeg",
  svg: "image/svg+xml",
  zip: "application/zip",
};
