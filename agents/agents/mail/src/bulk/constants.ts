// WARNING: Outlook's search returns at most 1,000 matches, so an Outlook plan stops there whatever this allows.
export const MAX_BULK_MESSAGES = 2_000;

export const BULK_CHUNK_SIZE = 100;

export const BULK_SAMPLE_SIZE = 5;

export const BULK_PREVIEW_TTL_MS = 24 * 60 * 60 * 1000;

export const BULK_PLAN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export const BULK_RECENT_PLANS = 10;

export const BULK_TALLY_GROUPS = 25;

export const BULK_GROUPINGS = ["sender", "domain", "month"] as const;

export const BULK_LIST_SIZE = 200;

export const BULK_SNIPPET_CHARACTERS = 140;
