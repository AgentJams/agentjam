import { MarkdownPromptRenderer } from "@4arch/strompt";
import {
  LEDGER_FILE,
  openRows,
  type Acceptance,
  type Requirements,
} from "@agentjam/lib-harness";
import { artifact, attachment, type IncomingTask } from "@agentjam/sdk";
import { createHash } from "node:crypto";
import { MAX_TITLE_CHARS } from "../bugReports/constants.js";
import { firstLine, readTextAttachments } from "../bugReports/utils.js";
import type { ChangePlan } from "../coder/types.js";
import {
  LEDGER_MIME_TYPE,
  PLAN_ARTIFACT_KEY,
  PLAN_FILE_NAME,
  PULL_REQUESTS_ARTIFACT_KEY,
  PULL_REQUESTS_FILE_NAME,
  UNJUDGED_REASON,
} from "./constants.js";
import type { FeatureRow } from "./models.js";
import type {
  FeatureAcceptance,
  FeatureBuildRecord,
  FeatureRequest,
  JudgedFeatureRow,
  PlannedStep,
  StoredFeatureStep,
} from "./types.js";

export const readFeatureRequest = async ({
  text,
  attachments,
}: IncomingTask): Promise<FeatureRequest> => {
  const { shown, omittedNames } = await readTextAttachments(attachments);

  const renderer = new MarkdownPromptRenderer();

  renderer.section("feature request", (section) => {
    section.subsection("Request", (subsection) => {
      subsection.text(text);
    });

    for (const { name, text: attachmentText } of shown) {
      section.subsection(`Attachment ${name}`, (subsection) => {
        subsection.text(attachmentText);
      });
    }

    if (omittedNames.length > 0) {
      section.subsection("Attachments not shown", (subsection) => {
        subsection.text(omittedNames.join(", "));
      });
    }
  });

  return {
    title: firstLine(text).slice(0, MAX_TITLE_CHARS),
    text: renderer.render(),
  };
};

export const coderTaskKey = ({ from, id }: IncomingTask, step: string) => {
  const hex = createHash("sha256")
    .update(`${from}/${id}/${step}`)
    .digest("hex");

  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join("-");
};

export const featureRows = (
  steps: Pick<StoredFeatureStep, "rows">[],
): FeatureRow[] => steps.flatMap(({ rows = [] }) => rows);

const rowNumber = ({ id }: FeatureRow) => Number(/\d+$/.exec(id)?.[0] ?? 0);

/**
 * Turns the steps the coder agent planned into the steps a build keeps: at most `maxSteps` of them,
 * each with its acceptance rows numbered for the feature's ledger.
 *
 * Postcondition: no acceptance row is dropped. Steps past `maxSteps` are folded into the last step
 * kept, and each row's id is one no row in `taken` has.
 *
 * @param steps The steps of the coder agent's `plan.json`, in order.
 * @param maxSteps The most steps to keep, at least one.
 * @param taken The rows the build already has, which the new rows are numbered after.
 * @return The steps to build.
 */
export const planSteps = (
  steps: ChangePlan["steps"],
  maxSteps: number,
  taken: FeatureRow[] = [],
): PlannedStep[] => {
  const kept = steps.slice(0, maxSteps - 1);
  const folded = steps.slice(maxSteps - 1);
  const [last] = folded;

  const fitted =
    last === undefined
      ? kept
      : [
          ...kept,
          {
            title: last.title,
            description: folded
              .map(({ description }) => description)
              .join("\n\n"),
            acceptance: folded.flatMap(({ acceptance }) => acceptance),
          },
        ];

  let next = Math.max(0, ...taken.map(rowNumber)) + 1;

  return fitted.map(({ title, description, acceptance }) => {
    const rows = openRows(acceptance, next).map(({ id, text }) => ({
      id,
      text,
    }));

    next += rows.length;

    return { title, description, rows };
  });
};

export const ledgerAttachment = (rows: Pick<FeatureRow, "id" | "text">[]) => {
  const requirements: Requirements = {
    rows: rows.map(({ id, text }) => ({ id, text })),
  };

  return attachment(`${JSON.stringify(requirements, null, 1)}\n`, {
    name: LEDGER_FILE,
    mimeType: LEDGER_MIME_TYPE,
  });
};

export const judgedRows = (
  rows: FeatureRow[],
  acceptance: Acceptance,
): JudgedFeatureRow[] =>
  rows.map(({ id, text }) => {
    const judged = acceptance.rows.find((row) => row.id === id);

    return {
      id,
      text,
      met: judged?.met ?? false,
      reason: judged?.reason ?? UNJUDGED_REASON,
    };
  });

const stepLine = (
  { title, pullRequestUrl }: StoredFeatureStep,
  index: number,
  pending: string,
) => `${index + 1}. ${title}: ${pullRequestUrl ?? pending}`;

export const planReport = ({
  title,
  summary,
  steps,
  openQuestions = [],
}: FeatureBuildRecord) =>
  artifact(
    [
      `# ${title}`,
      summary ?? "",
      ...steps.map(
        ({ title: stepTitle, description, rows = [] }, index) =>
          `## ${index + 1}. ${stepTitle}\n\n${description}\n\n` +
          (rows.length === 0
            ? "No acceptance rows."
            : rows.map(({ id, text }) => `- ${id}: ${text}`).join("\n")),
      ),
      ...(openQuestions.length === 0
        ? []
        : [
            `## Open questions\n\n${openQuestions.map((question) => `- ${question}`).join("\n")}`,
          ]),
    ].join("\n\n"),
    {
      name: PLAN_FILE_NAME,
      mimeType: "text/markdown",
      key: PLAN_ARTIFACT_KEY,
    },
  );

const acceptanceLines = ({ rows }: FeatureAcceptance) =>
  rows
    .map(
      ({ id, text, met, reason }) =>
        `- [${met ? "x" : " "}] ${id}: ${text}${reason ? ` (${reason})` : ""}`,
    )
    .join("\n");

export const pullRequestsReport = (
  { steps }: FeatureBuildRecord,
  outcome: string,
  acceptance?: FeatureAcceptance,
) =>
  artifact(
    [
      outcome,
      steps
        .map((step, index) => stepLine(step, index, "not opened"))
        .join("\n"),
      ...(acceptance === undefined || acceptance.rows.length === 0
        ? []
        : [`## Acceptance\n\n${acceptanceLines(acceptance)}`]),
    ].join("\n\n"),
    {
      name: PULL_REQUESTS_FILE_NAME,
      mimeType: "text/markdown",
      key: PULL_REQUESTS_ARTIFACT_KEY,
    },
  );
