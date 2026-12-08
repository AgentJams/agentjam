import type { Budget } from "@agentjam/lib-harness";

export const ARCHIVE_FILE_NAME = "repo.tar.gz";

export const REPO_DIR_NAME = "repo";

export const UNPACK_COMMAND = `sec code unpack --archive ${ARCHIVE_FILE_NAME}`;

export const SCAN_COMMAND = "sec code scan";

export const REPORT_CHECK_COMMAND = "sec code report --check";

export const REPORT_FORCE_COMMAND = "sec code report";

export const RECORD_REVIEW_COMMAND = "sec code review";

export const CODE_REVIEW_FILE_NAME = "code-review.md";

export const CODE_FINDINGS_FILE_NAME = "code-findings.json";

export const STATIC_FILE_NAME = "static.json";

export const SETUP_TIMEOUT_MS = 15 * 60_000;

export const REPORT_TIMEOUT_MS = 60_000;

export const CITED_LINES_AROUND = 20;

export const MAX_CITED_LINE_CHARS = 400;

export const REVIEW_BATCH_SIZE = 4;

export const MAX_REVIEW_DRAFTS = 2;

export const MAX_REVIEW_ATTEMPTS = 3;

export const WHITE_BOX_BUDGET: Budget = {
  targetMs: 25 * 60_000,
  ceilingMs: 50 * 60_000,
  maxCents: 1_500,
  pricedAt: "gpt-6.2-sol",
};

export const MAX_REVIEW_STEPS = 300;

export const MAX_REVIEW_NUDGES = 2;

export const MAX_FINISH_REFUSALS = 3;

export const CLOSING_TOOL = "finish";
