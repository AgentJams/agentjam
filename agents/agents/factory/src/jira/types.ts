import { z } from "zod";
import {
  MAX_POLL_INTERVAL_MINUTES,
  MIN_POLL_INTERVAL_MINUTES,
  PROJECT_KEY_PATTERN,
  SITE_PATTERN,
} from "./constants.js";

export const jiraTriggerConfigSchema = z
  .object({
    site: z
      .string()
      .regex(SITE_PATTERN)
      .describe("The Jira Cloud site, such as acme.atlassian.net"),
    project: z
      .string()
      .regex(PROJECT_KEY_PATTERN)
      .describe(
        "The key of the Jira project whose issues to watch, such as SHOP",
      ),
    label: z
      .string()
      .min(1)
      .optional()
      .describe("Fires when this label is added to an issue"),
    assigneeAccountId: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Fires when an issue is assigned to the Jira user with this account id, such as a bot account",
      ),
    pollIntervalMinutes: z
      .number()
      .int()
      .min(MIN_POLL_INTERVAL_MINUTES)
      .max(MAX_POLL_INTERVAL_MINUTES)
      .optional()
      .describe("How often to check the project for assigned issues"),
  })
  .refine(
    ({ label, assigneeAccountId }) =>
      label !== undefined || assigneeAccountId !== undefined,
    { message: "Set label, assigneeAccountId or both." },
  );

export type JiraTriggerConfig = z.infer<typeof jiraTriggerConfigSchema>;

export interface AccessibleResource {
  id: string;
  url: string;
  name: string;
}

export interface JiraChangelogItem {
  field: string;
  from: string | null;
  fromString: string | null;
  to: string | null;
  toString: string | null;
}

export interface JiraHistory {
  id: string;
  created: string;
  items: JiraChangelogItem[];
}

export interface JiraSearchIssue {
  id: string;
  key: string;
  fields: { summary: string };
  changelog?: { histories: JiraHistory[] };
}

export interface JiraAssignment {
  issue: JiraSearchIssue;
  history: JiraHistory;
}

export interface JiraSearchPage {
  issues: JiraSearchIssue[];
  nextPageToken?: string;
}

export interface JiraComment {
  author?: { displayName: string };
  body: string;
}

export interface JiraIssue {
  id: string;
  key: string;
  fields: {
    summary: string;
    description: string | null;
    status: { name: string; statusCategory: { key: string } };
    comment?: { comments: JiraComment[] };
  };
}

export interface JiraTransition {
  id: string;
  name: string;
  to: { name: string };
}

export interface JiraIssueReference {
  site: string;
  key: string;
}

export interface AssignedJiraIssueReference extends JiraIssueReference {
  historyId: string;
}

export interface JiraSite {
  site: string;
  cloudId: string;
}

/** The issue an `issue_assigned` run works on, as the Jira trigger fires it. */
export const assignedJiraIssueEventSchema = z.object({
  site: z.string(),
  key: z.string(),
});

export type AssignedJiraIssueEvent = z.infer<
  typeof assignedJiraIssueEventSchema
>;
