import type { MarkdownPromptRenderer } from "@4arch/strompt";
import type { LedgerRow, ModelBudget } from "@agentjam/lib-harness";
import type { TaskUpdateOptions } from "@agentjam/sdk";
import { z } from "zod";
import type { CiFailure, PullRequestTarget } from "../github/types.js";
import type { Change } from "../steering/types.js";
import type {
  MAINTENANCE_FOCUSES,
  SUPPORTED_MODELS,
  THINKING_LEVELS,
} from "./constants.js";

export type SupportedModel = (typeof SUPPORTED_MODELS)[number];

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export type ModelProvider = "openai" | "anthropic" | "google";

// Invariant: `input` excludes the cached tokens counted in `cacheRead` and `cacheWrite`.
export interface PiUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost: { total: number };
}

export interface PiContent {
  type: string;
  text?: string;
}

export interface PiMessage {
  role: string;
  content?: string | PiContent[];
  usage?: PiUsage;
  stopReason?: string;
  errorMessage?: string;
}

export type PiEvent =
  | {
      type: "tool_execution_start";
      toolCallId: string;
      toolName: string;
      args?: Record<string, unknown>;
    }
  | {
      type: "tool_execution_end";
      toolCallId: string;
      toolName: string;
      isError?: boolean;
    }
  | { type: "message_end"; message: PiMessage }
  | { type: "turn_end" }
  | { type: "compaction_end"; result?: { usage?: PiUsage } }
  | { type: "auto_retry_end"; success: boolean; finalError?: string };

export type ToolStart = Extract<PiEvent, { type: "tool_execution_start" }>;

export type ToolEnd = Extract<PiEvent, { type: "tool_execution_end" }>;

/** How a tool call reads for the requester while it runs, and once it has returned. */
export interface ToolProgress {
  working: string;
  done: string;
}

/** What a tool call does; browsing ones only read the checkout. */
export interface ToolActivity extends ToolProgress {
  browsing: boolean;
}

export interface PiRunCallbacks {
  onUpdate: (text: string, options: TaskUpdateOptions) => void;
  onCostCents: (costCents: number) => void;
  onEvent: (event: PiEvent) => void;
}

export interface PiRunResult {
  summary: string;
  failure: string | undefined;
}

export type PiJob =
  "pullRequest" | "investigation" | "review" | "plan" | "exploration";

export interface PiSession {
  id: string;
  forkFrom: string | undefined;
}

export type PiSessionStart =
  | { kind: "none" }
  | { kind: "named"; id: string }
  | { kind: "fork"; id: string; from: string };

/**
 * What a run's output file must hold beyond existing, as the gate extension checks it: `text` is
 * anything but blank, `plan` a change plan, and `acceptance` a verdict on every row of the ledger.
 */
export type OutputShape = "text" | "plan" | "acceptance";

export interface RequiredOutput {
  path: string;
  shape: OutputShape | undefined;
}

/**
 * What the finish gate asks of one pi run, which the gate extension reads as JSON from its flag,
 * with the run's budget scaled to its model.
 */
export interface GateOptions extends Pick<
  ModelBudget,
  "targetMs" | "ceilingMs" | "maxCents"
> {
  taskDirectory: string;
  questionFile: string;
  outputs: string[];
  shapes: Record<string, OutputShape>;
  ledger: boolean;
  checks: boolean;
  maxRefusals: number;
  memoryCgroup: string;
  changesDirectory: string | undefined;
  manifest: ManifestRules | undefined;
  descriptions: string[];
}

/** What the gate holds a pull request manifest to, when the task may open more than one pull request. */
export interface ManifestRules {
  file: string;
  branchPrefix: string;
  descriptionsDirectory: string;
  maxPullRequests: number;
}

/** How a run's last finish went, as the gate extension leaves it in the task directory. */
export const gateFileSchema = z.object({
  finished: z.boolean(),
  forced: z.boolean(),
  refusals: z.number(),
  overridden: z.array(z.string()),
});

export type GateFile = z.infer<typeof gateFileSchema>;

export interface PiCommand {
  model: SupportedModel;
  thinkingLevel: ThinkingLevel;
  prompt: string;
  job: PiJob;
  session: PiSessionStart;
  systemPromptPath: string;
  gate: GateOptions;
}

export interface PiPromptContext {
  repository: string;
  branch: string;
  baseBranch: string;
  target: PullRequestTarget;
  rewritable: boolean;
  job: PiJob;
  keepsSession: boolean;
  keepsLedger: boolean;
  maxPullRequests?: number;
  authenticatedHosts: readonly AuthenticatedHost[];
  /** Whether the agent delivers what this run writes to the outputs directory. */
  deliversOutputs?: boolean;
}

/**
 * The earlier work a forked session begins with: a study of the repository, such as an
 * investigation or a plan, or the task that opened the pull request now being worked on.
 */
export type EarlierWork = "study" | "opening";

/** The section of a prompt a builder adds subsections to, which Strompt doesn't export by name. */
export type PromptSection = Parameters<
  NonNullable<Parameters<MarkdownPromptRenderer["section"]>[1]>
>[0];

export type MaintenanceFocus = (typeof MAINTENANCE_FOCUSES)[number];

/** One kind of upkeep a Maintain Repository run may do: what it is, and the skill that guides it. */
export interface MaintenanceWork {
  skill: string;
  work: string;
}

/** The labeled issue a scheduled run resolves, as the prompt names it. */
export interface IssueSubject {
  repository: string;
  number: number;
  label: string;
}

/** The default branch's failed CI a scheduled run fixes, and the still open pull request an earlier run opened for it, if any. */
export interface FailedCiSubject {
  repository: string;
  branch: string;
  sha: string;
  failures: CiFailure[];
  pullRequest: number | undefined;
}

/** What a reviewer judges acceptance rows of: a change that isn't a pull request yet, or one under review. */
export type AcceptanceSubject = "change" | "pullRequest";

/** What a blind review found of a change: the rows it judged unmet, and the problems it saw. */
export interface RepairRequest {
  failed: LedgerRow[];
  comments: ReviewFile["comments"];
}

export interface AuthenticatedHost {
  host: string;
  header: string;
}

export const pullRequestFileSchema = z.object({
  title: z.string().trim().min(1),
});

export type PullRequestFile = z.infer<typeof pullRequestFileSchema>;

export const pullRequestsFileSchema = z.object({
  pullRequests: z
    .array(
      z.object({
        id: z.string().trim().min(1),
        branch: z.string(),
        base: z.string(),
        title: z.string().trim().min(1),
        descriptionPath: z.string(),
        rows: z.array(z.string()),
      }),
    )
    .min(1),
});

export type ManifestEntry = z.infer<
  typeof pullRequestsFileSchema
>["pullRequests"][number];

export const investigationFileSchema = z.object({
  realBug: z.boolean(),
  rootCause: z.string(),
  confidence: z.enum(["low", "medium", "high"]),
  suggestedFix: z.string(),
  files: z.array(z.string()),
});

export type InvestigationFile = z.infer<typeof investigationFileSchema>;

export const planFileSchema = z.object({
  summary: z.string(),
  steps: z.array(
    z.object({
      title: z.string(),
      description: z.string(),
      acceptance: z.array(z.string()),
    }),
  ),
  openQuestions: z.array(z.string()),
});

export type PlanFile = z.infer<typeof planFileSchema>;

export const reviewFileSchema = z.object({
  summary: z.string().trim().min(1),
  comments: z.array(
    z.object({
      path: z.string().trim().min(1),
      line: z.number().int().positive(),
      body: z.string().trim().min(1),
    }),
  ),
});

export type ReviewFile = z.infer<typeof reviewFileSchema>;

export const reviewRepliesFileSchema = z.object({
  threads: z
    .array(
      z.object({
        threadId: z.string().min(1),
        reply: z.string().trim().min(1),
        resolved: z.boolean(),
      }),
    )
    .default([]),
  comment: z.string().trim().optional(),
});

export type ReviewRepliesFile = z.infer<typeof reviewRepliesFileSchema>;

export const questionFileSchema = z.object({
  question: z.string().trim().min(1),
  context: z.string().trim().default(""),
});

export type QuestionFile = z.infer<typeof questionFileSchema>;

export interface AnsweredQuestion {
  prompt: string;
  question: QuestionFile;
  answer: string | undefined;
  canAskAgain: boolean;
  inSession: boolean;
}

export interface SteeredRun {
  prompt: string;
  changes: Change[];
  inSession: boolean;
}
