import type { EmailStatus } from "../verification/types.js";

export const APOLLO_MATCH_URL = "https://api.apollo.io/api/v1/people/match";
export const PROSPEO_ENRICH_URL = "https://api.prospeo.io/enrich-person";
export const HUNTER_FINDER_URL = "https://api.hunter.io/v2/email-finder";

export const APOLLO_LOCKED_EMAIL_MARKER = "email_not_unlocked";

export const MAX_EMAIL_GUESSES = 8;

export const ENRICHMENT_CONCURRENCY = 5;

export const DELIVERABLE_STATUS_RANK: EmailStatus[] = [
  "valid",
  "catch_all",
  "unknown",
  "risky",
];
