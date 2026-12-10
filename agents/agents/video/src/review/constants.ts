export const MAX_REVIEW_DRAFTS = 2;
export const MAX_CRAFT_FINDINGS = 6;

// INVARIANT: a sheet of ROW_STRIP_FRAMES frames is three across, wide enough to read a title; longer
// spans and the whole video take OVERVIEW_FRAMES, which are smaller. `vid strip` holds 16 at most.
export const ROW_STRIP_FRAMES = 6;
export const OVERVIEW_FRAMES = 12;
export const LONG_SPAN_SECONDS = 12;

// WARNING: a direction placed on a spoken phrase covers only the phrase, while its graphic may arrive
// just before and hold after, so its strip looks this far to either side.
export const SPAN_LEAD_SECONDS = 0.5;
export const SPAN_TAIL_SECONDS = 1.5;

export const MAX_STRIPS = 24;
export const STRIP_CONCURRENCY = 6;
export const STRIPS_TIMEOUT_MS = 4 * 60_000;
export const REVIEW_DIR = "out/review";
export const OVERVIEW_STRIP = "overview";
export const CLIP_STRIP_PREFIX = "clip-";

export const TRANSCRIPT_LINE_WORDS = 12;
export const MAX_TRANSCRIPT_LINES = 120;
