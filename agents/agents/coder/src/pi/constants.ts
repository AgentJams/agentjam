import type { Budget } from "@agentjam/lib-harness";
import { fileURLToPath } from "node:url";
import { REPO_SETUP_SCRIPT, SETUP_LOG_PATH } from "../sandbox/constants.js";
import { TASK_DIRECTORY } from "../task/constants.js";
import type {
  MaintenanceFocus,
  MaintenanceWork,
  ModelProvider,
  PiJob,
  SupportedModel,
  ThinkingLevel,
  ToolProgress,
} from "./types.js";

export const SUPPORTED_MODELS = [
  "gpt-6-luna",
  "gpt-6.1-terra",
  "gpt-6.1-sol",
  "gpt-6.2-sol",
  "gpt-6.2-astra",
  "claude-haiku-5-5",
  "claude-sonnet-5-5",
  "claude-opus-5-5",
  "claude-fable-5-2",
  "gemini-pro-latest",
  "gemini-flash-latest",
] as const;

export const DEFAULT_MODEL: SupportedModel = "gpt-6.1-sol";

export const DATA_RETAINING_MODELS: SupportedModel[] = ["claude-fable-5-2"];

export const MODEL_PROVIDERS: Record<SupportedModel, ModelProvider> = {
  "gpt-6-luna": "openai",
  "gpt-6.1-terra": "openai",
  "gpt-6.1-sol": "openai",
  "gpt-6.2-sol": "openai",
  "gpt-6.2-astra": "openai",
  "claude-haiku-5-5": "anthropic",
  "claude-sonnet-5-5": "anthropic",
  "claude-opus-5-5": "anthropic",
  "claude-fable-5-2": "anthropic",
  "gemini-pro-latest": "google",
  "gemini-flash-latest": "google",
};

export const THINKING_LEVELS = ["low", "medium", "high", "xhigh"] as const;

export const DEFAULT_THINKING_LEVEL: ThinkingLevel = "medium";

const ALL_THINKING_LEVELS = [...THINKING_LEVELS];
const GEMINI_THINKING_LEVELS: ThinkingLevel[] = ["low", "medium", "high"];

// Invariant: matches what the pinned pi supports for each model, so pi never clamps a requested level.
export const MODEL_THINKING_LEVELS: Record<SupportedModel, ThinkingLevel[]> = {
  "gpt-6-luna": ALL_THINKING_LEVELS,
  "gpt-6.1-terra": ALL_THINKING_LEVELS,
  "gpt-6.1-sol": ALL_THINKING_LEVELS,
  "gpt-6.2-sol": ALL_THINKING_LEVELS,
  "gpt-6.2-astra": ALL_THINKING_LEVELS,
  "claude-haiku-5-5": ALL_THINKING_LEVELS,
  "claude-sonnet-5-5": ALL_THINKING_LEVELS,
  "claude-opus-5-5": ALL_THINKING_LEVELS,
  "claude-fable-5-2": ALL_THINKING_LEVELS,
  "gemini-pro-latest": GEMINI_THINKING_LEVELS,
  "gemini-flash-latest": GEMINI_THINKING_LEVELS,
};

// INVARIANT: the real key never enters the sandbox; E2B swaps the provider's auth header in transit.
export const PI_PLACEHOLDER_API_KEY = "e2b-injected";

export const PI_TIMEOUT_MS = 60 * 60 * 1000;

// INVARIANT: every ceiling is below `PI_TIMEOUT_MS` by more than the finish gate's checks may
// take, so a run that is out of time is told so and wraps up before its command is killed. The
// costs were written for Claude Opus 5.5.
export const RUN_BUDGETS: Record<PiJob, Budget> = {
  pullRequest: {
    targetMs: 25 * 60_000,
    ceilingMs: 40 * 60_000,
    maxCents: 1500,
    pricedAt: "claude-opus-5-5",
  },
  investigation: {
    targetMs: 10 * 60_000,
    ceilingMs: 25 * 60_000,
    maxCents: 600,
    pricedAt: "claude-opus-5-5",
  },
  review: {
    targetMs: 8 * 60_000,
    ceilingMs: 20 * 60_000,
    maxCents: 400,
    pricedAt: "claude-opus-5-5",
  },
  plan: {
    targetMs: 10 * 60_000,
    ceilingMs: 25 * 60_000,
    maxCents: 600,
    pricedAt: "claude-opus-5-5",
  },
  exploration: {
    targetMs: 5 * 60_000,
    ceilingMs: 15 * 60_000,
    maxCents: 300,
    pricedAt: "claude-opus-5-5",
  },
};

// INVARIANT: written when the blind reviewer of an Opus or Fable task ran on Claude Sonnet 5.5, the
// dearest model a reviewer ran on then.
export const REVIEWER_BUDGET: Budget = {
  targetMs: 5 * 60_000,
  ceilingMs: 12 * 60_000,
  maxCents: 200,
  pricedAt: "claude-sonnet-5-5",
};

export const MAX_FINISH_REFUSALS = 2;

export const GATE_FLAG = "gate";

export const SYSTEM_PROMPT_PATH = "/home/user/.agentjam/system_prompt.md";

export const REVIEWER_SYSTEM_PROMPT_PATH =
  "/home/user/.agentjam/reviewer_system_prompt.md";

export const PULL_REQUEST_FILE_PATH = "/home/user/pull_request.json";

export const PULL_REQUEST_BODY_FILE_PATH = "/home/user/pull_request.md";

export const PULL_REQUESTS_FILE_PATH = "/home/user/pull_requests.json";

export const PULL_REQUEST_DESCRIPTIONS_DIRECTORY = "/home/user/pull_requests";

export const INVESTIGATION_FILE_PATH = "/home/user/investigation.json";

export const REVIEW_FILE_PATH = "/home/user/review.json";

export const PLAN_FILE_PATH = "/home/user/plan.json";

export const ANSWER_FILE_PATH = "/home/user/answer.md";

export const CREDENTIAL_PLACEHOLDER = "agentjam-injected";

export const QUESTION_FILE_PATH = "/home/user/question.json";

export const REVIEW_REPLIES_FILE_PATH = "/home/user/review_replies.json";

export const MAX_QUESTIONS = 3;

export const QUESTION_REPLY_TIMEOUT_MS = 30 * 60 * 1000;

export const OUTPUT_FILE_PATHS = [
  PULL_REQUEST_FILE_PATH,
  PULL_REQUEST_BODY_FILE_PATH,
  PULL_REQUESTS_FILE_PATH,
  PULL_REQUEST_DESCRIPTIONS_DIRECTORY,
  INVESTIGATION_FILE_PATH,
  REVIEW_FILE_PATH,
  PLAN_FILE_PATH,
  ANSWER_FILE_PATH,
  QUESTION_FILE_PATH,
  REVIEW_REPLIES_FILE_PATH,
];

export const MAX_REVIEW_COMMENTS = 30;

export const MAX_LISTED_FILES = 20;

export const SKILLS_DIRECTORY = "/home/user/.agentjam/skills";

export const SKILLS_SOURCE_DIRECTORY = fileURLToPath(
  new URL("../../skills/", import.meta.url),
);

// INVARIANT: every name is a directory of `skills/`, and every directory there is named by a job.
export const JOB_SKILLS: Record<PiJob, readonly string[]> = {
  pullRequest: [
    "stacked-pull-requests",
    "split-into-pull-requests",
    "resolve-merge-conflicts",
    "fix-ci-failures",
    "review-before-committing",
    "write-pull-request-description",
    "remove-ai-slop",
    "verify-changes",
    "spec-from-request",
    "plan-the-change",
    "test-driven-development",
    "systematic-debugging",
    "ui-changes",
    "database-migrations",
    "api-design",
    "performance",
    "security-review",
    "upgrade-dependencies",
    "repair-flaky-tests",
    "cover-untested-code",
    "ffmpeg",
  ],
  investigation: [
    "systematic-debugging",
    "performance",
    "security-review",
    "ffmpeg",
  ],
  review: [
    "security-review",
    "database-migrations",
    "api-design",
    "performance",
  ],
  plan: [
    "plan-the-change",
    "spec-from-request",
    "explore-a-codebase",
    "database-migrations",
    "api-design",
    "ffmpeg",
  ],
  exploration: [
    "explore-a-codebase",
    "security-review",
    "performance",
    "ffmpeg",
  ],
};

export const MAINTENANCE_FOCUSES = [
  "dependencies",
  "flaky-tests",
  "coverage",
] as const;

// INVARIANT: each focus names the skill the pull request job loads for it, in the order a run
// without a focus considers them.
export const MAINTENANCE_WORK: Record<MaintenanceFocus, MaintenanceWork> = {
  "flaky-tests": {
    skill: "repair-flaky-tests",
    work: "repair one test that passes and fails on the same code",
  },
  dependencies: {
    skill: "upgrade-dependencies",
    work: "upgrade one dependency, or one group that must move together, after reading what changed between the two versions",
  },
  coverage: {
    skill: "cover-untested-code",
    work: "add the tests one piece of code that matters is missing",
  },
};

// INVARIANT: pi only reads sessions the pi installed beside them wrote. Sessions travel in a
// principal's snapshot, a resumed task's sandbox or a kept one and nowhere else, and none is reused
// once `PI_PACKAGE` changes: `RepoSnapshotServices.claim` skips the snapshot, `CodingSandbox.reconnect`
// kills the sandbox and `CodingSandbox.adopt` passes it over, since the template's tag covers
// `PI_PACKAGE`. A task then finds no earlier session and starts its own.
export const SESSIONS_DIRECTORY = "/home/user/.agentjam/sessions";

export const SESSION_RETENTION_DAYS = 14;

export const MAX_KEPT_SESSIONS = 30;

export const MAX_UPDATE_LENGTH = 120;

export const HEARTBEAT_DELAY_MS = 60_000;

export const HEARTBEAT_INTERVAL_MS = 2 * 60_000;

export const BROWSING_UPDATE_INTERVAL_MS = 15_000;

export const EDIT_CHECK_INTERVAL_MS = 10_000;

export const MAX_NAMED_EDITS = 3;

export const EDITING_TOOLS = new Set(["edit", "write"]);

export const NAMED_COMMAND_UPDATES: Record<
  string,
  Record<string, ToolProgress> | undefined
> = {
  dev: {
    check: { working: "Running checks", done: "Ran checks" },
    prove: {
      working: "Proving the new tests fail without the fix",
      done: "Proved the new tests fail without the fix",
    },
    scan: { working: "Scanning for secrets", done: "Scanned for secrets" },
    detect: {
      working: "Detecting the repository's tooling",
      done: "Detected the repository's tooling",
    },
  },
  git: {
    commit: { working: "Committing", done: "Committed" },
    push: { working: "Pushing", done: "Pushed" },
  },
};

export const TEST_COMMAND_PROGRESS: ToolProgress = {
  working: "Running tests",
  done: "Ran tests",
};

export const SCRIPT_PROGRESS: ToolProgress = {
  working: "Running a script",
  done: "Ran a script",
};

export const TEST_COMMAND_PATTERN =
  /^(?:(?:pnpm|npm|yarn|bun)(?: run)? test\b|(?:pnpm |npx |yarn |bunx )?(?:exec )?(?:vitest|jest|mocha|pytest)\b|(?:uv run |poetry run )?(?:python3? -m )?pytest\b|go test\b|cargo test\b|make test\b)/;

export const COMMAND_TOKEN_PATTERN =
  /"((?:[^"\\]|\\.)*)"|'([^']*)'|(&&|\|\||[;|])|((?:[^\s"';|&]|&(?!&))+)/g;

export const ENVIRONMENT_ASSIGNMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;

export const STDIN_SCRIPT_PATTERN = /^(?:python3?|node|bash|sh) -(?:\s|$)/;

export const SEARCH_VALUE_FLAGS = new Set([
  "-A",
  "-B",
  "-C",
  "-g",
  "--glob",
  "-t",
  "--type",
  "-T",
  "--type-not",
  "-m",
  "--max-count",
  "--include",
  "--exclude",
]);

export const SETUP_GUIDANCE =
  "Dependencies from an earlier task on this repository may already be installed, so install or update them " +
  "only as needed. Before your first command, do the one-time setup the repository's README, CONTRIBUTING or " +
  "AGENTS.md documents, such as installing its pinned tools or its git hooks, unless `dev detect` shows it's done. " +
  `If the repository has ${REPO_SETUP_SCRIPT}, it already ran, with its output in ${SETUP_LOG_PATH}.`;

export const TESTING_GUIDANCE =
  "While you iterate, run only the tests your change touches. Run a whole suite at most once more, " +
  `writing its output to a file under ${TASK_DIRECTORY}/, such as \`<command> > ${TASK_DIRECTORY}/suite.log 2>&1\`, ` +
  "and read its failures from that file instead of running the suite again to see them.";

export const EDITING_GUIDANCE =
  "Make edits with your edit and write tools rather than with scripts, sed or heredocs, so each change " +
  "is easy to follow.";

export const ADOPTED_CHECKOUT_NOTE =
  "That task stopped before it finished, and this checkout is the one it worked in, so whatever it " +
  "changed is still here, committed or not. Check the repository's state and build on it rather than " +
  "starting over.";

export const TRACKED_EVENT_TYPES = new Set([
  "tool_execution_start",
  "tool_execution_end",
  "message_end",
  "turn_end",
  "compaction_end",
  "auto_retry_end",
]);

export const UNAUTHORIZED_PATTERN =
  /\b401\b|unauthorized|invalid[ _-]?api[ _-]?key/i;
