import { artifact, type TaskRecap } from "@agentjam/sdk";
import type { IncidentRecord } from "../incidents/types.js";
import {
  ACTION_ITEMS_SECTION,
  CLOCK_TIME,
  CODE,
  MAX_SHOWN_PLACEHOLDERS,
  PLACEHOLDER,
  POSTMORTEM_ARTIFACT_KEY,
  POSTMORTEM_FILE,
  SECTION_HEADING,
  TABLE_SEPARATOR,
  TIMELINE_SECTION,
} from "./constants.js";
import type { PostmortemCheck } from "./types.js";

export const postmortemArtifact = (text: string) =>
  artifact(text, {
    name: POSTMORTEM_FILE,
    mimeType: "text/markdown",
    key: POSTMORTEM_ARTIFACT_KEY,
  });

const dated = (label: string, date: Date | undefined) =>
  date === undefined ? [] : [`- ${label}: ${date.toISOString()}`];

const noted = (label: string, value: string | undefined) =>
  value === undefined ? [] : [`- ${label}: ${value}`];

export const incidentBrief = (incident: IncidentRecord) =>
  [
    `# Incident: ${incident.title}`,
    [
      `- Repository: ${incident.repository}`,
      `- Reported through: ${incident.source}`,
      `- Status: ${incident.status}`,
      `- Reports of it: ${incident.occurrences}`,
      ...dated("First reported", incident.createdAt),
      ...dated("Last reported", incident.lastReportedAt),
      ...noted("Issue", incident.issueUrl),
      ...noted("Fix", incident.pullRequestUrl),
      ...dated("Fix merged", incident.mergedAt),
      ...dated("Fix verified, with no recurrence", incident.verifiedAt),
      ...dated("Recurred after the fix", incident.recurredAt),
    ].join("\n"),
    "## Root cause found in the code",
    incident.rootCause === undefined
      ? "The code was not investigated, or no cause was found."
      : `${incident.rootCause} (${incident.confidence ?? "unknown"} confidence)`,
  ].join("\n\n") + "\n";

const headings = (markdown: string) =>
  [...markdown.matchAll(SECTION_HEADING)].map(([, heading = ""]) => heading);

const sectionBody = (markdown: string, heading: string) => {
  const [, after = ""] = markdown.split(new RegExp(`^## +${heading} *$`, "m"));

  return after.split(/^## /m)[0] ?? "";
};

const tableRows = (section: string) =>
  section
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("|") && !TABLE_SEPARATOR.test(line))
    .slice(1)
    .map((line) =>
      line
        .slice(1, -1)
        .split("|")
        .map((cell) => cell.trim()),
    );

export const isUnwritten = (postmortem: string, starter: string) =>
  postmortem.trim() === "" || postmortem.trim() === starter.trim();

const unwritten: PostmortemCheck = (postmortem, starter) =>
  isUnwritten(postmortem, starter)
    ? `${POSTMORTEM_FILE} is still the starter. Fill every part of it in from the evidence.`
    : undefined;

const missingSections: PostmortemCheck = (postmortem, starter) => {
  const written = headings(postmortem);
  const missing = headings(starter).filter((one) => !written.includes(one));

  return missing.length === 0
    ? undefined
    : `${POSTMORTEM_FILE} has no "## ${missing.join('", "## ')}" section. Keep every section of the starter, ` +
        "and say under it what isn't known rather than leaving it out.";
};

const placeholders: PostmortemCheck = (postmortem) => {
  const left = [
    ...new Set(postmortem.replace(CODE, "").match(PLACEHOLDER) ?? []),
  ];

  return left.length === 0
    ? undefined
    : `${POSTMORTEM_FILE} still has ${left.length} of the starter's placeholders, such as ` +
        `${left.slice(0, MAX_SHOWN_PLACEHOLDERS).join(", ")}. Replace each with what the evidence shows, ` +
        'or with "not known" and what would show it.';
};

const untimedTimeline: PostmortemCheck = (postmortem) =>
  tableRows(sectionBody(postmortem, TIMELINE_SECTION)).some(([time = ""]) =>
    CLOCK_TIME.test(time),
  )
    ? undefined
    : `The ${TIMELINE_SECTION} table has no row with a time. Give each event its time in UTC, from ` +
      "obs timeline, the deploys, the alerts or the incident's record.";

const emptyActions: PostmortemCheck = (postmortem) =>
  tableRows(sectionBody(postmortem, ACTION_ITEMS_SECTION)).some(
    (cells) => cells[0] !== "" && cells.at(-1) !== "",
  )
    ? undefined
    : `The ${ACTION_ITEMS_SECTION} table has no row with both an action and how to tell it is done.`;

// INVARIANT: the checks run in this order, the first that finds something refusing the finish.
export const POSTMORTEM_CHECKS: PostmortemCheck[] = [
  unwritten,
  missingSections,
  placeholders,
  untimedTimeline,
  emptyActions,
];

export const withDraftNotes = (postmortem: string, problems: string[]) =>
  // INVARIANT: a postmortem handed in with checks still failing says which, so nobody reads a part
  // the evidence never filled as a finding.
  problems.length === 0
    ? postmortem
    : `${postmortem.trimEnd()}\n\n## Draft notes\n\nThis postmortem was handed in before it passed its checks:\n\n` +
      `${problems.map((problem) => `- ${problem}`).join("\n")}\n`;

export const recappedPostmortem = async ({
  artifacts,
}: Pick<TaskRecap, "artifacts">) => {
  const recapped = artifacts.find(
    (one) => one.type === "text" && one.name === POSTMORTEM_FILE,
  );

  return recapped?.type === "text" ? recapped.read() : undefined;
};
