import type { CodedChange } from "../checkpoints/types.js";

/**
 * One pull request of a change split into several, as the host opens it.
 *
 * INVARIANT: `branch` is the task's branch followed by `-<id>`, and `parent`, when set, is the id
 * of an entry listed before this one, whose branch is `baseBranch`.
 */
export interface PlannedPullRequest {
  id: string;
  branch: string;
  baseBranch: string;
  parent: string | undefined;
  title: string;
  descriptionPath: string;
  rows: string[];
}

/** How far the host got with one split pull request, as the task's checkpoint records it. */
export interface SplitPullRequest {
  id: string;
  branch: string;
  pushedSha?: string;
  number?: number;
  url?: string;
}

export interface PublishedPullRequest extends PlannedPullRequest {
  pushedSha: string;
  number: number;
  url: string;
  labelFailure: string | undefined;
}

/** A change pi split into several pull requests, reviewed and ready to push. */
export interface SplitChange {
  planned: PlannedPullRequest[];
  coded: CodedChange;
}

export interface PullRequestsInfoFile {
  repository: string;
  pullRequests: {
    id: string;
    number: number;
    url: string;
    branch: string;
    baseBranch: string;
  }[];
}
