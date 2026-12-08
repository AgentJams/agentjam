export const SHOT_CONCURRENCY = 8;
export const SHOTS_GROUP = "Shots";
export const MAX_SHOT_STEPS = 40;
export const SHOT_LAYERS = ["full", "overlay"] as const;

export const CHECK_TIMEOUT_MS = 4 * 60_000;
export const RENDER_TIMEOUT_MS = 20 * 60_000;

// INVARIANT: matches SHOT_ID in template/studio/common.py, so an id is safe in a path and a command.
export const SHOT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
