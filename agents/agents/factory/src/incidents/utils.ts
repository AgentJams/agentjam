import { artifact } from "@agentjam/sdk";
import {
  IN_PROGRESS_STATUSES,
  INVESTIGATION_REPORT_KEY,
  INVESTIGATION_REPORT_NAME,
  PULL_REQUEST_REPORT_KEY,
  PULL_REQUEST_REPORT_NAME,
  RETRYABLE_STATUSES,
  STALE_AFTER_MS,
} from "./constants.js";
import type { IncidentRecord, Triage } from "./types.js";

export const investigationReport = (text: string) =>
  artifact(text, {
    name: INVESTIGATION_REPORT_NAME,
    mimeType: "text/markdown",
    key: INVESTIGATION_REPORT_KEY,
  });

export const pullRequestReport = (text: string) =>
  artifact(text, {
    name: PULL_REQUEST_REPORT_NAME,
    mimeType: "text/markdown",
    key: PULL_REQUEST_REPORT_KEY,
  });

export const knownIncidentReports = ({ kind, incident }: Triage) => {
  const reason =
    kind === "repeat"
      ? "This report was already handled, so it wasn't investigated again."
      : "This report describes an incident the factory already handles, so it wasn't investigated again.";

  return [
    investigationReport(`${reason}\n\n${describeIncident(incident)}`),
    pullRequestReport(
      incident.pullRequestUrl === undefined
        ? "No new pull request was opened."
        : `No new pull request was opened, since ${incident.pullRequestUrl} already fixes this incident.`,
    ),
  ];
};

export const isRetryable = ({ status, updatedAt }: IncidentRecord, now: Date) =>
  RETRYABLE_STATUSES.includes(status) ||
  (IN_PROGRESS_STATUSES.includes(status) &&
    now.getTime() - updatedAt.getTime() > STALE_AFTER_MS);

export const describeIncident = ({
  _id,
  title,
  status,
  occurrences,
  rootCause,
  confidence,
  issueUrl,
  pullRequestUrl,
}: IncidentRecord) =>
  [
    `Incident: ${title}`,
    `Status: ${status}`,
    `Reports: ${occurrences}`,
    ...(rootCause === undefined
      ? []
      : [`Root cause (${confidence ?? "unknown"} confidence): ${rootCause}`]),
    ...(issueUrl === undefined ? [] : [`Issue: ${issueUrl}`]),
    ...(pullRequestUrl === undefined
      ? []
      : [`Pull request: ${pullRequestUrl}`]),
    `Incident id: ${_id.toString()}`,
  ].join("\n");
