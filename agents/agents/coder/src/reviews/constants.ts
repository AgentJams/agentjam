export const REVIEW_FEEDBACK_TRIGGER_NAME = "review_feedback";

export const DEFAULT_REVIEW_ROUNDS = 5;

export const REVIEW_SUBSCRIPTION_DAYS = 14;

export const MAX_REVIEW_ROUNDS = 10;

export const WATCH_TICK_MS = 15 * 1000;

export const REVIEW_QUIET_MS = 2 * 60 * 1000;

export const RECONCILE_INTERVAL_MS = 10 * 60 * 1000;

export const STALE_ROUND_MS = 3 * 60 * 60 * 1000;

export const IDLE_WATCH_MS = 7 * 24 * 60 * 60 * 1000;

export const WATCH_TTL_SECONDS = 30 * 24 * 60 * 60;

export const HANDLED_FEEDBACK_TTL_SECONDS = 30 * 24 * 60 * 60;

// INVARIANT: every comment the agent posts ends with this marker, so it never mistakes its own
// replies, which GitHub shows as the requester's, for new feedback.
export const REPLY_MARKER = "<!-- agentjam-coder -->";
