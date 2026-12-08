export const VERIFICATION_REPORT_NAME = "verification.md";

export const VERIFICATION_REPORT_KEY = "verification";

export const DEFAULT_WATCH_DAYS = 3;

export const MAX_WATCH_DAYS = 30;

export const DEFAULT_SETTLE_MINUTES = 60;

export const MAX_SETTLE_MINUTES = 24 * 60;

// INVARIANT: one run checks at most this many fixes, oldest first, so a schedule's run stays short
// and the ones left are checked by the next run.
export const MAX_VERIFIED_INCIDENTS = 25;

// INVARIANT: each page is one Search Logs task, so a fix's recount costs at most this many.
export const MAX_RECOUNT_LOG_PAGES = 5;

export const DAY_MS = 24 * 60 * 60_000;

export const MINUTE_MS = 60_000;
