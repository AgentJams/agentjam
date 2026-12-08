export const LEASE_RENEW_INTERVAL_MS = 5_000;

export const SCAN_INTERVAL_MS = 10_000;

// INVARIANT: SELF_FENCE_AFTER_MS + maximum clock skew between instances < LEASE_TTL_MS, so an
// instance stops its watchers before any other instance sees their leases expire and claims them.
export const SELF_FENCE_AFTER_MS = 15_000;
export const LEASE_TTL_MS = 25_000;

export const MAX_WATCHES_PER_INSTANCE = Number(
  process.env.MAX_WATCHES_PER_INSTANCE ?? 500,
);

export const WATCH_CACHE_TTL_SECONDS = 30;

export const LEASES_KEY = "mail:leases";
export const LEASES_SEEDED_KEY = "mail:leases:seeded";

export const WATCH_POLL_INTERVAL_MS = 20_000;

export const CLAIM_TTL_MS = 7 * 24 * 60 * 60_000;

// INVARIANT: RESYNC_SLACK_MS is far below CLAIM_TTL_MS, so the emails a resync lists again still have the
// claims that stop them from being handled twice.
export const RESYNC_SLACK_MS = 60 * 60_000;

// WARNING: an email's receipt time comes from the mail provider's clock, so emails that arrived just
// after the watch started can look older than it. This grace keeps them.
export const WATCH_START_GRACE_MS = 60_000;

export const DRAFT_MESSAGE_ID_DOMAIN = "drafts.agentjam.com";

export const REPLY_PROBABILITY_THRESHOLD = 0.5;

export const MAX_EMAIL_CHARACTERS = 8_000;
