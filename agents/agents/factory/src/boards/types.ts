import { modelChoiceSchema, type SupportedModel } from "@agentjam/lib-models";
import { z } from "zod";
import type { LinkedIssue } from "../coder/types.js";
import { REPOSITORY_PATTERN } from "../github/constants.js";

export type BoardProvider = "github" | "jira";

export type BoardColumn = "inProgress" | "inReview";

export interface BoardComment {
  author: string;
  body: string;
}

export interface BoardIssue {
  id: string;
  key: string;
  url: string;
  title: string;
  body: string;
  open: boolean;
  comments: BoardComment[];
}

/**
 * The operations every issue board supports, in provider-neutral terms. Issues are referenced by the key a
 * human would recognize, such as `owner/name#12` on GitHub, and each adapter maps columns to its own statuses.
 */
export interface BoardAdapter {
  readonly provider: BoardProvider;

  /**
   * Reads an issue with its description and comments.
   *
   * @param key The issue's key.
   * @return The issue.
   */
  getIssue(key: string): Promise<BoardIssue>;

  /**
   * Comments on an issue.
   *
   * @param issue The issue to comment on.
   * @param body The comment, in Markdown.
   * @return Resolves once the comment is posted.
   */
  comment(issue: BoardIssue, body: string): Promise<void>;

  /**
   * Moves an issue's card to a column of the board, when the board has one configured for it.
   *
   * Postcondition: the issue has the column's status, or is unchanged when no status is configured for it.
   *
   * @param issue The issue to move.
   * @param column The column to move it to.
   * @return Whether the card moved.
   */
  moveCard(issue: BoardIssue, column: BoardColumn): Promise<boolean>;

  /**
   * Says how the fix's pull request links the issue.
   *
   * @param issue The issue the pull request resolves.
   * @return The link the coder agent's Implement Change puts in the pull request.
   */
  linkFor(issue: BoardIssue): LinkedIssue;
}

export interface IssueWork {
  adapter: BoardAdapter;
  issueKey: string;
  repository: string;
  baseBranch: string | undefined;
  draft: boolean;
  model: SupportedModel;
}

export const githubProjectSchema = z.object({
  owner: z
    .string()
    .min(1)
    .describe("The user or organization that owns the project"),
  number: z.number().int().positive().describe("The project's number"),
  statusField: z
    .string()
    .min(1)
    .default("Status")
    .describe("The project's single-select status field"),
  inProgress: z
    .string()
    .min(1)
    .default("In Progress")
    .describe("The status for an issue the coder agent is working on"),
  inReview: z
    .string()
    .min(1)
    .default("In Review")
    .describe("The status for an issue whose pull request is open"),
});

export type GitHubProjectSettings = z.output<typeof githubProjectSchema>;

export const githubIssuesInputSchema = z.object({
  baseBranch: z
    .string()
    .min(1)
    .optional()
    .describe(
      "The branch to open pull requests against, which defaults to the repository's default branch",
    ),
  draft: z
    .boolean()
    .default(false)
    .describe("Whether pull requests open as drafts"),
  project: githubProjectSchema
    .optional()
    .describe(
      "A GitHub project whose board shows each issue's card, moved as the work progresses",
    ),
  ...modelChoiceSchema().shape,
});

export type GitHubIssuesInput = z.output<typeof githubIssuesInputSchema>;

export const jiraIssuesInputSchema = z.object({
  repository: z
    .string()
    .regex(REPOSITORY_PATTERN)
    .describe("The GitHub repository the issues' code lives in, as owner/name"),
  baseBranch: z
    .string()
    .min(1)
    .optional()
    .describe(
      "The branch to open pull requests against, which defaults to the repository's default branch",
    ),
  draft: z
    .boolean()
    .default(false)
    .describe("Whether pull requests open as drafts"),
  inProgress: z
    .string()
    .min(1)
    .default("In Progress")
    .describe("The status to move an issue to when work on it starts"),
  inReview: z
    .string()
    .min(1)
    .default("In Review")
    .describe("The status to move an issue to once its pull request opens"),
  ...modelChoiceSchema().shape,
});

export type JiraIssuesInput = z.output<typeof jiraIssuesInputSchema>;

export type JiraStatuses = Pick<JiraIssuesInput, BoardColumn>;
