import { artifact, type LabeledContent } from "@agentjam/sdk";
import type { GitHubIssue } from "../github/types.js";
import {
  BACKLOG_OUTCOMES,
  BACKLOG_REPORT_KEY,
  BACKLOG_REPORT_NAME,
  OUTCOME_HEADINGS,
} from "./constants.js";
import type {
  BacklogClassification,
  BacklogOutcome,
  TriagedIssue,
} from "./types.js";

export const backlogReport = (text: string) =>
  artifact(text, {
    name: BACKLOG_REPORT_NAME,
    mimeType: "text/markdown",
    key: BACKLOG_REPORT_KEY,
  });

export const reportText = (reports: LabeledContent[]) =>
  reports
    .flatMap(({ content }) => (typeof content === "string" ? [content] : []))
    .join("\n\n");

export const labelNames = ({ labels }: GitHubIssue) =>
  labels.map((label) => (typeof label === "string" ? label : label.name));

export const classificationProblems = (
  { issues }: BacklogClassification,
  numbers: number[],
) => {
  const classified = issues.map(({ number }) => number);
  const missing = numbers.filter((number) => !classified.includes(number));
  const unknown = classified.filter((number) => !numbers.includes(number));

  const selfDuplicates = issues.filter(
    ({ number, duplicateOf }) => duplicateOf === number,
  );

  return [
    ...(missing.length === 0
      ? []
      : [
          `Issues ${missing.map((one) => `#${one}`).join(", ")} aren't classified`,
        ]),
    ...(unknown.length === 0
      ? []
      : [
          `Issues ${unknown.map((one) => `#${one}`).join(", ")} weren't in the list`,
        ]),
    ...(new Set(classified).size === classified.length
      ? []
      : ["An issue is classified more than once"]),
    ...selfDuplicates.map(
      ({ number }) => `Issue #${number} can't be a duplicate of itself`,
    ),
  ];
};

const section = (outcome: BacklogOutcome, triaged: TriagedIssue[]) => {
  const found = triaged.filter((one) => one.outcome === outcome);

  return found.length === 0
    ? []
    : [
        `## ${OUTCOME_HEADINGS[outcome]}`,
        found
          .map(({ issue, notes }) =>
            [
              `- [#${issue.number}](${issue.html_url}) ${issue.title}`,
              ...notes.map((note) => `  - ${note}`),
            ].join("\n"),
          )
          .join("\n"),
      ];
};

export const backlogMarkdown = (
  repository: string,
  triaged: TriagedIssue[],
  notes: string[],
) =>
  [
    `# Backlog triage: ${repository}`,
    triaged.length === 0
      ? "No open issue was left to triage."
      : `${triaged.length} ${triaged.length === 1 ? "issue was" : "issues were"} triaged: ` +
        BACKLOG_OUTCOMES.flatMap((outcome) => {
          const count = triaged.filter((one) => one.outcome === outcome).length;

          return count === 0
            ? []
            : [`${count} ${OUTCOME_HEADINGS[outcome].toLowerCase()}`];
        }).join(", ") +
        ".",
    ...notes,
    ...BACKLOG_OUTCOMES.flatMap((outcome) => section(outcome, triaged)),
  ].join("\n\n") + "\n";
