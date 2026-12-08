import type { Acceptance } from "@agentjam/lib-harness";
import type { UploadData } from "e2b";
import { z } from "zod";
import type { SandboxSecret } from "../credentials/types.js";
import type { GitHubUser, PullRequestTarget } from "../github/types.js";
import type {
  GateFile,
  PiJob,
  PiRunCallbacks,
  PiRunResult,
  PiSession,
  QuestionFile,
  ReviewFile,
  SupportedModel,
  ThinkingLevel,
} from "../pi/types.js";
import type { Steering } from "../steering/services.js";

export interface ProviderCredential {
  host: string;
  header: string;
  valuePrefix: string;
  secretName: string;
  environmentVariable: string;
}

export interface CommandOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface SandboxFile {
  path: string;
  data: UploadData;
}

export interface ListedFile {
  name: string;
  bytes: number;
}

export interface BootOptions {
  taskId: string;
  /** The first task of the task's chain of follow-ups, whose later tasks may adopt the sandbox once it's kept. */
  chain: string;
  snapshotId: string | undefined;
  repository: string;
  baseBranch: string;
  branch: string;
  target: PullRequestTarget;
  rewritable: boolean;
  user: GitHubUser;
  model: SupportedModel;
  thinkingLevel: ThinkingLevel;
  job: PiJob;
  session: PiSession | undefined;
  keepsLedger: boolean;
  /** How many pull requests the task may split its change into: 1 unless it opens new ones and its input allows more. */
  maxPullRequests: number;
  branchPushed: boolean;
  secrets: SandboxSecret[];
}

export interface CodingRunOptions extends PiRunCallbacks {
  prompt: string;
  signal: AbortSignal;
  steering?: Steering | undefined;
}

export interface CodingRunResult extends PiRunResult {
  commitCount: number;
  question: QuestionFile | undefined;
  gate: GateFile | undefined;
}

/** How a kept sandbox's checkout stood when its task stopped, so the follow-up that adopts it carries on from there. */
export const keptCheckoutSchema = z.object({
  branch: z.string(),
  branches: z.array(z.string()).default([]),
  baseBranch: z.string(),
  rewritable: z.boolean(),
  baseSha: z.string(),
  checkoutSha: z.string(),
  remoteSha: z.string().optional(),
});

export type KeptCheckout = z.infer<typeof keptCheckoutSchema>;

/** What a checkout set aside while the warm snapshot is taken comes back with: its branches, its uncommitted changes and the branch it had checked out. */
export interface SetAsideCheckout {
  head: string;
  branches: { ref: string; sha: string }[];
  /** The commit `git stash create` made of the uncommitted changes, if there were any. */
  changes: string | undefined;
}

export interface SnapshotOptions {
  /** Whether the checkout comes back once the snapshot is taken, for the sandbox to be kept. */
  keepsCheckout: boolean;
}

/** What a blind reviewer made of a change: its verdict on each acceptance row, and the problems it saw. */
export interface BlindReviewResult extends PiRunResult {
  acceptance: Acceptance | undefined;
  review: ReviewFile | undefined;
}
