import type {
  AssignedJiraIssueReference,
  JiraChangelogItem,
  JiraHistory,
  JiraIssueReference,
  JiraTriggerConfig,
} from "./types.js";

export const jiraIssueKey = ({ site, key }: JiraIssueReference) =>
  `${site}/${key}`;

export const parseJiraIssueKey = (issueKey: string): JiraIssueReference => {
  const [site, key] = issueKey.split("/");

  if (!site || !key) {
    throw new Error(`"${issueKey}" doesn't name a Jira issue`);
  }

  return { site, key };
};

export const jiraIssueUrl = ({ site, key }: JiraIssueReference) =>
  `https://${site}/browse/${key}`;

export const assignedJiraIssueEventId = ({
  site,
  key,
  historyId,
}: AssignedJiraIssueReference) => `${site}:${key}@${historyId}`;

export const quoteJql = (value: string) =>
  `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

const labelsIn = (labels: unknown) =>
  // WARNING: Jira names a changelog field `toString`, which reads as Object.prototype.toString when it's absent.
  typeof labels === "string" ? labels.split(" ") : [];

const isWorkAssignmentItem = (
  { field, to, fromString, toString }: JiraChangelogItem,
  { label, assigneeAccountId }: JiraTriggerConfig,
) => {
  if (field === "assignee") {
    return assigneeAccountId !== undefined && to === assigneeAccountId;
  }

  if (field === "labels") {
    return (
      label !== undefined &&
      labelsIn(toString).includes(label) &&
      !labelsIn(fromString).includes(label)
    );
  }

  return false;
};

export const isWorkAssignment = (
  { items }: JiraHistory,
  config: JiraTriggerConfig,
) => items.some((item) => isWorkAssignmentItem(item, config));
