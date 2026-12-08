import { WORKSPACE_DIR } from "../sandbox/constants.js";

// WARNING: the gate's reading is written outside the project directory, since it holds every
// finding's script and output and nothing in it is for delivery.
export const GATE_FILE = `${WORKSPACE_DIR}/gate.json`;

export const GATE_COMMAND = `sec gate --out ${GATE_FILE}`;

export const GATE_TIMEOUT_MS = 15 * 60_000;

export const RECORD_TIMEOUT_MS = 60_000;

export const MAX_FINISH_REFUSALS = 3;

export const REVIEW_BATCH_SIZE = 4;

export const MAX_REVIEW_DRAFTS = 2;

export const MAX_REVIEW_ATTEMPTS = 3;

export const MAX_SHOWN_OUTPUT_CHARS = 4_000;

// INVARIANT: these are the statuses `template/sec/coverage.py` gives a category, `unset` being one
// nobody has stated.
export const COVERAGE_STATUSES = [
  "covered",
  "partial",
  "not-covered",
  "not-applicable",
  "unset",
] as const;

export const UNSET_COVERAGE = "unset";

export const COVERED_STATUSES: readonly string[] = [
  "covered",
  "not-applicable",
];

export const COVERAGE_LEDGER_NAME = "coverage-ledger.json";
