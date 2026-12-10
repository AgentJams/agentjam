export const MIN_RESUMED_TIMEOUT_MS = 60_000;
export const KEEP_PAUSE_DELAY_MS = 5_000;
export const SWEEP_INTERVAL_MS = 6 * 60 * 60_000;
// INVARIANT: E2B doesn't bill a paused sandbox, so keeping one this long costs nothing.
export const KEPT_FOR_MS = 7 * 24 * 60 * 60_000;
export const MAX_CHAIN_SANDBOXES = 20;
export const MAX_LISTED_DEPTH = 8;
export const DEFAULT_BUILD_COMMAND = "pnpm template:build";
export const KEEPABLE_METADATA = { keepable: "true" };
// INVARIANT: a kept sandbox is adopted only before this share of its keep is left, so the sweep doesn't
// shut it down under the task that took it over.
export const ADOPT_MARGIN_SHARE = 1 / 7;
export const MARKER_DIR = ".workbench";
export const OWNER_FILE = "owner.txt";
export const CLAIMED_FILE = "claimed.txt";
export const MAX_SHELL_OUTPUT_HEAD_CHARS = 2000;
export const MAX_SHELL_OUTPUT_TAIL_CHARS = 6000;
