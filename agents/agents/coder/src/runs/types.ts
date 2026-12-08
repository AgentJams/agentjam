import type { SkippedUpload } from "@agentjam/lib-harness";
import type { TaskCheckpoint } from "../checkpoints/models.js";
import type {
  AccessibleRepository,
  PullRequestTarget,
} from "../github/types.js";
import type {
  PiJob,
  PiSession,
  SupportedModel,
  ThinkingLevel,
} from "../pi/types.js";
import type { CodingSandbox } from "../sandbox/services.js";
import type { CodingRunResult } from "../sandbox/types.js";
import type { TaskBrief } from "../task/types.js";

export interface BranchPlan {
  target: PullRequestTarget;
  baseBranch: string;
  branch: string;
  rewritable: boolean;
}

export interface RepositoryRequest {
  repository: string;
  model: SupportedModel;
}

export interface Resumption {
  checkpoint: TaskCheckpoint | undefined;
  reconnected: boolean;
  /** Whether the sandbox is the one the task this one follows up on kept. */
  adopted: boolean;
  /** The files sent with the task, or with the earlier task, that couldn't be copied in, and why. */
  leftOut: SkippedUpload[];
}

export interface Reconnection {
  sandbox: CodingSandbox;
  resumption: Resumption;
}

export type SandboxWork = (
  sandbox: CodingSandbox,
  resumption: Resumption,
) => Promise<void>;

export interface SandboxSession {
  token: string;
  repository: AccessibleRepository;
  plan: BranchPlan;
  model: SupportedModel;
  thinkingLevel: ThinkingLevel;
  job: PiJob;
  session: PiSession | undefined;
  continues: string | undefined;
  keepsLedger: boolean;
  maxPullRequests: number;
  brief: TaskBrief;
}

/**
 * One of the jobs that read a repository without pushing: which pi job it is, whether it keeps
 * a session a later task can continue, and how its progress and failure read.
 */
export interface Study {
  job: PiJob;
  keepsSession: boolean;
  activity: string;
  done: string;
  subject: string;
}

export type StudyDelivery = (
  sandbox: CodingSandbox,
  run: CodingRunResult,
  repository: AccessibleRepository,
) => Promise<void>;
