import type { DevCheck, OutputShape } from "./types.js";

export const GATE_FLAG = "gate";

export const REFUSAL_MESSAGE_TYPE = "agentjam-gate";

export const CHANGE_MESSAGE_TYPE = "agentjam-change";

export const PENDING_CHANGES = "pending";

export const DELIVERED_CHANGES = "delivered";

export const LEDGER_FILE = "ledger.json";

export const SEEDED_LEDGER_FILE = "attachments/ledger.json";

export const GATE_FILE = "gate.json";

export const CHECKS_FILE = "checks.json";

export const PROVE_FILE = "prove.json";

export const DESCRIPTION_REFUSAL_FILE = "description-refused";

export const DEV_SUBCOMMANDS = [
  "detect",
  "check",
  "ci",
  "prove",
  "shot",
  "record",
  "scan",
  "ledger",
];

export const OWN_DEV_PATHS = ["dev", "bin/dev"];

export const FENCE_PATTERN = /^\s*(`{3,}|~{3,})/;

export const CLOSING_FENCE_PATTERN = /^\s*(`{3,}|~{3,})\s*$/;

export const CODE_SPAN_PATTERN = /(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g;

export const SHELL_PROMPT_PATTERN = /^\$\s+/;

export const EXECUTABLE_MODES = ["100755", "120000"];

export const MEMORY_EVENTS_FILE = "memory.events";

export const MEMORY_LIMIT_FILE = "memory.max";

export const OUTPUT_SHAPES: OutputShape[] = ["text", "plan", "acceptance"];

export const PLAN_EXAMPLE =
  '{"summary": "...", "steps": [{"title": "...", "description": "...", "acceptance": ["..."]}], "openQuestions": ["..."]}';

export const ACCEPTANCE_EXAMPLE =
  '{"rows": [{"id": "r1", "met": true, "reason": "..."}]}';

export const MANIFEST_EXAMPLE =
  '{"pullRequests": [{"id": "api", "branch": "<prefix>api", "base": "base", "title": "...", "descriptionPath": "<directory>/api.md", "rows": ["r1"]}]}';

export const MANIFEST_BASE = "base";

export const MANIFEST_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,29}$/;

export const GIT_TIMEOUT_MS = 30 * 1000;

export const EDITING_TOOLS = ["edit", "write"];

export const CALLS_ALLOWED_PAST_CEILING = 12;

export const CHECK_TIMEOUT_MS = 15 * 60 * 1000;

export const SCAN_TIMEOUT_MS = 3 * 60 * 1000;

export const DEV_CHECKS: DevCheck[] = [
  {
    command: ["check"],
    timeout: CHECK_TIMEOUT_MS,
    advice:
      "Fix what your change broke. When a failure isn't your change's, show that it fails the same way on the base commit and say so in your summary.",
  },
  {
    command: ["scan", "--secrets"],
    timeout: SCAN_TIMEOUT_MS,
    advice:
      "Take the secret out of the change and out of every commit that holds it.",
  },
];

export const FAILED_EXIT_CODE = 1;

export const MAX_PROBLEM_CHARS = 4000;
