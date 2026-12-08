import type { Budget } from "@agentjam/lib-harness";
import type { BacklogOutcome } from "./types.js";

export const BACKLOG_REPORT_NAME = "backlog.md";

export const BACKLOG_REPORT_KEY = "backlog";

export const DEFAULT_BACKLOG_ISSUES = 25;

export const MAX_BACKLOG_ISSUES = 50;

// INVARIANT: a run starts at most this many coder tasks whatever its input asks for, since each
// reproduction is a priced Investigate task and each fix a priced Implement Change task.
export const DEFAULT_BACKLOG_INVESTIGATIONS = 2;

export const MAX_BACKLOG_INVESTIGATIONS = 5;

export const DEFAULT_BACKLOG_FIXES = 1;

export const MAX_BACKLOG_FIXES = 3;

// INVARIANT: a page holds pull requests too, so this many pages are read to find the open issues.
export const MAX_ISSUE_PAGES = 3;

export const CLASSIFICATION_BUDGET: Budget = {
  targetMs: 3 * 60_000,
  ceilingMs: 6 * 60_000,
  maxCents: 60,
  pricedAt: "gpt-6-luna",
};

export const CLASSIFICATION_CHUNK_SIZE = 10;

export const MAX_CLASSIFICATION_DRAFTS = 2;

export const CLASSIFICATION_NOUN = "classification";

export const MAX_CLASSIFIED_BODY_CHARS = 1_500;

export const MAX_SHOWN_LABELS = 100;

export const MAX_COMMENTED_REPORT_CHARS = 4_000;

export const DUPLICATE_LABEL = "duplicate";

export const BACKLOG_OUTCOMES = [
  "duplicate",
  "reproduced",
  "fix",
  "labeled",
  "left",
] as const;

export const OUTCOME_HEADINGS: Record<BacklogOutcome, string> = {
  fix: "Sent to a fix",
  reproduced: "Reproduction asked of the coder",
  duplicate: "Duplicates",
  labeled: "Labeled",
  left: "Left as they are",
};
