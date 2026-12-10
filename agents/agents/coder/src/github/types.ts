import type { RestEndpointMethodTypes } from "@octokit/rest";

export type WorkflowRun =
  RestEndpointMethodTypes["actions"]["listWorkflowRunsForRepo"]["response"]["data"]["workflow_runs"][number];

export type WorkflowJob =
  RestEndpointMethodTypes["actions"]["listJobsForWorkflowRun"]["response"]["data"]["jobs"][number];

export interface FailedJob {
  run: WorkflowRun;
  job: WorkflowJob | undefined;
}

export interface RepositoryRef {
  owner: string;
  name: string;
}

export interface AccessibleRepository {
  id: number;
  fullName: string;
  defaultBranch: string;
}

export type RepositoryAccess =
  | { status: "granted"; repository: AccessibleRepository }
  | { status: "readOnly"; repository: AccessibleRepository }
  | { status: "hidden" };

export type RepositoryPermission = "read" | "push";

export interface AccessRequest {
  reason: string;
  url: string;
}

export interface GitHubUser {
  id: number;
  login: string;
  name: string;
}

export interface CiFailure {
  workflow: string;
  job: string;
  steps: string[];
  url: string;
  log: string;
}

export type CiOutcome =
  | { status: "passed" }
  | { status: "failed"; failures: CiFailure[] }
  | { status: "noRuns" }
  | { status: "timedOut" };

/** How far a commit's GitHub Actions runs got while some are still running. */
export interface CiProgress {
  finished: number;
  total: number;
  failedWorkflows: string[];
}

export interface CiWatch {
  signal: AbortSignal;
  timeoutMs: number;
  onProgress: (progress: CiProgress) => Promise<void>;
}

/** How a commit's GitHub Actions runs stand right now: `failed` only once every run finished. */
export type CiStatus = "passed" | "failed" | "running" | "noRuns";

export interface Issue {
  number: number;
  title: string;
  body: string;
  url: string;
  open: boolean;
  labels: string[];
}

export interface PullRequestInfo {
  number: number;
  url: string;
  headBranch: string;
  baseBranch: string;
}

export type PullRequestTarget =
  | { kind: "new"; stackedOn: PullRequestInfo | undefined }
  | { kind: "existing"; pullRequest: PullRequestInfo };

export interface NewPullRequest {
  title: string;
  body: string;
  head: string;
  base: string;
  draft: boolean;
}

export interface OpenedPullRequest {
  number: number;
  url: string;
}

export interface ReviewComment {
  path: string;
  line: number;
  body: string;
}

export interface NewReview {
  commitId: string;
  body: string;
  comments: ReviewComment[];
}

export type ChangedLines = Map<string, Set<number>>;

export interface FeedbackComment {
  id: string;
  author: string;
  isBot: boolean;
  body: string;
  createdAt: string;
}

export interface ReviewThread {
  id: string;
  path: string;
  line: number | undefined;
  isResolved: boolean;
  isOutdated: boolean;
  comments: FeedbackComment[];
}

export interface ReviewSummary extends FeedbackComment {
  state: string;
}

export interface ReviewState {
  status: "OPEN" | "CLOSED" | "MERGED";
  threads: ReviewThread[];
  reviews: ReviewSummary[];
}

export interface GitHubAccessTokenResponse {
  access_token?: string;
  error?: string;
  error_description?: string;
}

export interface GraphQLAuthor {
  login: string;
  __typename: string;
}

export interface GraphQLComment {
  id: string;
  body: string;
  createdAt: string;
  state: string;
  author: GraphQLAuthor | null;
}

export interface GraphQLReview {
  id: string;
  body: string;
  state: string;
  submittedAt: string | null;
  author: GraphQLAuthor | null;
}

export interface GraphQLReviewState {
  repository: {
    pullRequest: {
      state: ReviewState["status"];
      reviewThreads: {
        nodes: {
          id: string;
          path: string;
          line: number | null;
          isResolved: boolean;
          isOutdated: boolean;
          comments: { nodes: GraphQLComment[] };
        }[];
      };
      reviews: { nodes: GraphQLReview[] };
    } | null;
  } | null;
}
