import type { CheckpointKey, CheckpointLevel } from "./types.js";

export const CHECKPOINT_LEVELS = ["none", "key", "all"] as const;

export const CHECKPOINTS_BY_LEVEL: Record<CheckpointLevel, CheckpointKey[]> = {
  none: [],
  key: ["script", "style", "edit"],
  all: ["script", "style", "storyboard", "edit"],
};

export const CHECKPOINT_TIMEOUT_MS = 10 * 60_000;
export const MAX_REVISIONS_PER_CHECKPOINT = 2;
