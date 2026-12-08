import type { Acceptance } from "@agentjam/lib-harness";
import type { OpenedPullRequest } from "../github/types.js";
import type { ReviewFile } from "../pi/types.js";

export interface TaskKey {
  requester: string;
  taskId: string;
}

export interface SandboxCheckpoint {
  sandboxId: string;
  sandboxStartedAt: Date;
  template?: string;
  baseSha: string;
  checkoutSha: string;
}

export interface ResumableSandbox extends SandboxCheckpoint {
  pushedSha?: string;
}

export interface CodedChange {
  summary: string;
  notes: string[];
  acceptance?: Acceptance;
}

export interface PushedChanges extends CodedChange {
  pushedSha: string;
}

export interface PublishedResult {
  result: string;
  pullRequest: OpenedPullRequest;
}

export interface PostedReview {
  reviewUrl: string;
  review: ReviewFile;
  acceptance?: Acceptance;
}
