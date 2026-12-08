export interface GitHubUser {
  login: string;
}

export interface GitHubLabel {
  name: string;
}

export interface GitHubIssue {
  number: number;
  node_id: string;
  title: string;
  body: string | null;
  html_url: string;
  state: "open" | "closed";
  labels: (GitHubLabel | string)[];
  pull_request?: unknown;
}

export interface GitHubPullRequest {
  number: number;
  html_url: string;
  state: "open" | "closed";
  merged_at: string | null;
}

export interface GitHubDeployment {
  id: number;
  sha: string;
  ref: string;
  environment: string;
  created_at: string;
}

export interface GitHubDeploymentStatus {
  state: string;
  created_at: string;
}

export interface GitHubRelease {
  tag_name: string;
  html_url: string;
  draft: boolean;
  published_at: string | null;
}

export interface GitHubIssueComment {
  html_url: string;
  body?: string;
  user: GitHubUser | null;
}

export interface GitHubGraphQLResponse<T> {
  data?: T;
  errors?: { message: string }[];
}

export interface GitHubProject {
  owner: string;
  number: number;
  statusField: string;
}

export interface ProjectStatusFieldResult {
  repositoryOwner: {
    projectV2: {
      id: string;
      field: { id?: string; options?: { id: string; name: string }[] } | null;
    } | null;
  } | null;
}

export interface AddProjectItemResult {
  addProjectV2ItemById: { item: { id: string } };
}

export interface IssueDraft {
  title: string;
  body: string;
}

export interface IssueReference {
  repository: string;
  number: number;
}
