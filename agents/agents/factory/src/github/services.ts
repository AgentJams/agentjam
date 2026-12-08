import type { JsonObject, Trigger } from "@agentjam/sdk";
import {
  githubTriggers,
  type GitHubIssueAssignedData,
} from "@agentjam/sdk/github";
import { githubOAuth } from "../connections/constants.js";
import { WatermarkCommands } from "../watermarks/commands.js";
import { GitHubCommands } from "./commands.js";
import {
  ADD_PROJECT_ITEM_MUTATION,
  GITHUB_PAGE_SIZE,
  ISSUE_POLL_INTERVAL_MINUTES,
  MAX_ISSUE_TITLE_CHARS,
  PROJECT_STATUS_FIELD_QUERY,
  SET_PROJECT_ITEM_STATUS_MUTATION,
} from "./constants.js";
import {
  type AddProjectItemResult,
  type GitHubIssue,
  type GitHubProject,
  type IssueDraft,
  type ProjectStatusFieldResult,
} from "./types.js";
import { parseIssueUrl, parsePullRequestUrl } from "./utils.js";

class Services {
  private readonly triggers = githubTriggers(githubOAuth, {
    watermarks: WatermarkCommands,
    pollIntervalMinutes: ISSUE_POLL_INTERVAL_MINUTES,
  });

  public assignedIssueTrigger(): Trigger<JsonObject, GitHubIssueAssignedData> {
    return this.triggers.issue_assigned;
  }

  public async loadIssue(token: string, repository: string, number: number) {
    const [issue, comments] = await Promise.all([
      GitHubCommands.getIssue(token, repository, number),
      GitHubCommands.listIssueComments(token, repository, number),
    ]);

    return { issue, comments };
  }

  public async fileIssue(
    token: string,
    repository: string,
    { title, body }: IssueDraft,
  ) {
    const issue = await GitHubCommands.createIssue(token, repository, {
      title: title.slice(0, MAX_ISSUE_TITLE_CHARS),
      body,
    });

    return issue.html_url;
  }

  public async commentOnIssue(token: string, issueUrl: string, body: string) {
    const { repository, number } = parseIssueUrl(issueUrl);

    await GitHubCommands.createIssueComment(token, repository, number, body);
  }

  public async listOpenIssues(
    token: string,
    repository: string,
    pages: number,
  ) {
    const issues: GitHubIssue[] = [];

    for (let page = 1; page <= pages; page++) {
      const batch = await GitHubCommands.listOpenIssues(
        token,
        repository,
        page,
      );

      issues.push(...batch.filter((issue) => issue.pull_request === undefined));

      if (batch.length < GITHUB_PAGE_SIZE) {
        break;
      }
    }

    return issues;
  }

  public async listLabelNames(token: string, repository: string) {
    const labels = await GitHubCommands.listLabels(token, repository);

    return labels.map(({ name }) => name);
  }

  public async labelIssue(
    token: string,
    repository: string,
    number: number,
    labels: string[],
  ) {
    await GitHubCommands.addIssueLabels(token, repository, number, labels);
  }

  public async reopenIssue(token: string, issueUrl: string, body: string) {
    const { repository, number } = parseIssueUrl(issueUrl);

    await GitHubCommands.createIssueComment(token, repository, number, body);
    await GitHubCommands.reopenIssue(token, repository, number);
  }

  public loadPullRequest(token: string, pullRequestUrl: string) {
    const { repository, number } = parsePullRequestUrl(pullRequestUrl);

    return GitHubCommands.getPullRequest(token, repository, number);
  }

  /**
   * Sets an issue's status on a GitHub project's board, adding the issue to the project if it isn't on it.
   *
   * Precondition: the token has the `project` scope, and the project has a single-select status field.
   *
   * @param token An access token that can write to the project.
   * @param project The project's owner and number, and the name of its status field.
   * @param issueNodeId The issue's GraphQL node id.
   * @param status The name of the status option to move the issue to, such as "In Progress".
   * @return Resolves once the issue has the status.
   * @throws {Error} If the project, its status field or the option doesn't exist, or GitHub refuses a request.
   */
  public async moveProjectItem(
    token: string,
    { owner, number, statusField }: GitHubProject,
    issueNodeId: string,
    status: string,
  ) {
    const { repositoryOwner } =
      await GitHubCommands.graphql<ProjectStatusFieldResult>(
        token,
        PROJECT_STATUS_FIELD_QUERY,
        { owner, number, field: statusField },
      );

    const project = repositoryOwner?.projectV2;
    const fieldId = project?.field?.id;
    const option = project?.field?.options?.find(({ name }) => name === status);

    if (!project || fieldId === undefined || option === undefined) {
      throw new Error(
        `${owner}'s project ${number} has no "${status}" option in its "${statusField}" single-select field`,
      );
    }

    const { addProjectV2ItemById } =
      await GitHubCommands.graphql<AddProjectItemResult>(
        token,
        ADD_PROJECT_ITEM_MUTATION,
        { project: project.id, content: issueNodeId },
      );

    await GitHubCommands.graphql(token, SET_PROJECT_ITEM_STATUS_MUTATION, {
      project: project.id,
      item: addProjectV2ItemById.item.id,
      field: fieldId,
      option: option.id,
    });
  }
}

export const GitHubServices = new Services();
