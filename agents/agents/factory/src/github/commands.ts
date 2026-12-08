import {
  GITHUB_API_URL,
  GITHUB_API_VERSION,
  GITHUB_GRAPHQL_URL,
  GITHUB_PAGE_SIZE,
  ISSUE_COMMENTS_PAGE_SIZE,
} from "./constants.js";
import type {
  GitHubDeployment,
  GitHubDeploymentStatus,
  GitHubGraphQLResponse,
  GitHubIssue,
  GitHubIssueComment,
  GitHubLabel,
  GitHubPullRequest,
  GitHubRelease,
  IssueDraft,
} from "./types.js";

class GitHub {
  public getIssue(token: string, repository: string, number: number) {
    return this.request<GitHubIssue>(
      token,
      "GET",
      `/repos/${repository}/issues/${number}`,
    );
  }

  public listIssueComments(token: string, repository: string, number: number) {
    return this.request<GitHubIssueComment[]>(
      token,
      "GET",
      `/repos/${repository}/issues/${number}/comments?per_page=${ISSUE_COMMENTS_PAGE_SIZE}`,
    );
  }

  public createIssue(token: string, repository: string, draft: IssueDraft) {
    return this.request<GitHubIssue>(
      token,
      "POST",
      `/repos/${repository}/issues`,
      draft,
    );
  }

  public createIssueComment(
    token: string,
    repository: string,
    number: number,
    body: string,
  ) {
    return this.request<GitHubIssueComment>(
      token,
      "POST",
      `/repos/${repository}/issues/${number}/comments`,
      { body },
    );
  }

  public listOpenIssues(token: string, repository: string, page: number) {
    // INVARIANT: GitHub lists pull requests among a repository's issues, each marked `pull_request`.
    return this.request<GitHubIssue[]>(
      token,
      "GET",
      `/repos/${repository}/issues?state=open&sort=created&direction=desc&per_page=${GITHUB_PAGE_SIZE}&page=${page}`,
    );
  }

  public listLabels(token: string, repository: string) {
    return this.request<GitHubLabel[]>(
      token,
      "GET",
      `/repos/${repository}/labels?per_page=${GITHUB_PAGE_SIZE}`,
    );
  }

  public addIssueLabels(
    token: string,
    repository: string,
    number: number,
    labels: string[],
  ) {
    return this.request<GitHubLabel[]>(
      token,
      "POST",
      `/repos/${repository}/issues/${number}/labels`,
      { labels },
    );
  }

  public reopenIssue(token: string, repository: string, number: number) {
    return this.request<GitHubIssue>(
      token,
      "PATCH",
      `/repos/${repository}/issues/${number}`,
      { state: "open" },
    );
  }

  public getPullRequest(token: string, repository: string, number: number) {
    return this.request<GitHubPullRequest>(
      token,
      "GET",
      `/repos/${repository}/pulls/${number}`,
    );
  }

  public listDeployments(
    token: string,
    repository: string,
    environment: string | undefined,
  ) {
    const filter =
      environment === undefined
        ? ""
        : `&environment=${encodeURIComponent(environment)}`;

    return this.request<GitHubDeployment[]>(
      token,
      "GET",
      `/repos/${repository}/deployments?per_page=${GITHUB_PAGE_SIZE}${filter}`,
    );
  }

  public listDeploymentStatuses(token: string, repository: string, id: number) {
    return this.request<GitHubDeploymentStatus[]>(
      token,
      "GET",
      `/repos/${repository}/deployments/${id}/statuses?per_page=${GITHUB_PAGE_SIZE}`,
    );
  }

  public listReleases(token: string, repository: string) {
    return this.request<GitHubRelease[]>(
      token,
      "GET",
      `/repos/${repository}/releases?per_page=${GITHUB_PAGE_SIZE}`,
    );
  }

  public async graphql<T>(
    token: string,
    query: string,
    variables: Record<string, unknown>,
  ): Promise<T> {
    const { data, errors } = await this.request<GitHubGraphQLResponse<T>>(
      token,
      "POST",
      GITHUB_GRAPHQL_URL,
      { query, variables },
    );

    if (errors !== undefined || data === undefined) {
      throw new Error(
        `GitHub's GraphQL API refused the request: ${errors?.map(({ message }) => message).join("; ")}`,
      );
    }

    return data;
  }

  private async request<T>(
    token: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const url = new URL(path, GITHUB_API_URL);

    const response = await fetch(url, {
      method,
      headers: {
        ...this.headers(token),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    if (!response.ok) {
      throw new Error(
        `GitHub answered ${response.status} for ${method} ${url.pathname}: ${await response.text()}`,
      );
    }

    return (await response.json()) as T;
  }

  private headers(token: string) {
    return {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": GITHUB_API_VERSION,
    };
  }
}

export const GitHubCommands = new GitHub();
