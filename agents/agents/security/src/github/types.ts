import { z } from "zod";

export const mergeTriggerConfigSchema = z.object({
  deploymentEnvironment: z
    .string()
    .min(1)
    .optional()
    .describe(
      "The GitHub deployment environment that serves the website, such as production. When set, " +
        "each run waits for the merge commit to deploy there before testing",
    ),
});

export interface GitHubPullRequest {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  merged_at: string | null;
  merge_commit_sha: string | null;
  changed_files?: number;
  base: { ref: string };
  user: { login: string } | null;
}

export interface GitHubPullRequestFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
}

export interface GitHubDeployment {
  id: number;
}

export type GitHubDeploymentState =
  | "error"
  | "failure"
  | "inactive"
  | "in_progress"
  | "queued"
  | "pending"
  | "success";

export interface GitHubDeploymentStatus {
  state: GitHubDeploymentState;
}

export interface ChangedFile {
  path: string;
  status: string;
  additions: number;
  deletions: number;
  patch: string;
}

export interface MergedChanges {
  repository: string;
  number: number;
  title: string;
  description: string;
  url: string;
  author: string;
  baseBranch: string;
  mergeCommitSha: string | null;
  files: ChangedFile[];
  omittedFileCount: number;
}

export type DeploymentOutcome = "succeeded" | "failed" | "timed_out";

export interface GitHubRepository {
  full_name: string;
  default_branch: string;
  /** What the token's user may do in the repository, which GitHub leaves out for an anonymous request. */
  permissions?: { admin: boolean };
}

/** A repository its requester administers, and the branch of it to read. */
export interface OwnedRepository {
  repository: string;
  branch: string;
}
