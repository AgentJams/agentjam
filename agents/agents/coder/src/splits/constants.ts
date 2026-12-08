import type { CiOutcome } from "../github/types.js";

export const MANIFEST_BASE = "base";

export const SPLIT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,29}$/;

export const CI_STATUS_DESCRIPTIONS: Record<CiOutcome["status"], string> = {
  passed: "CI passed",
  noRuns: "no GitHub Actions runs started",
  timedOut: "CI didn't finish in time",
  failed: "CI failed",
};
