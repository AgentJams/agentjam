import {
  unmetRows,
  uploadsNote,
  type LedgerRow,
  type Remark,
  type Uploads,
} from "@agentjam/lib-harness";
import { posix } from "node:path";
import type { DeliverableGuide } from "../kinds/types.js";
import type { ResearchOrder, ResearcherOutcome } from "../researcher/types.js";
import { PROJECT_DIR } from "../sandbox/constants.js";
import {
  DEFAULT_FILE_TYPE,
  FILE_TYPES,
  PROJECT_PACK_NAME,
  UNVERIFIED_MARK,
} from "./constants.js";
import type { Concession, Standing, UndeliveredFile } from "./types.js";

export const briefText = (request: string) =>
  `# Research brief\n\n${request.trim()}\n`;

export const followUpBrief = (earlier: string, request: string, date: Date) =>
  `${earlier.trimEnd()}\n\n## Follow-up, ${date.toISOString().slice(0, 10)}\n\n${request.trim()}\n`;

export const attachmentsSection = (uploads: Uploads) => {
  const note = uploadsNote(uploads, PROJECT_DIR);

  return note === "" ? "" : `\n## Attached files\n\n${note}\n`;
};

export const fileType = (path: string) =>
  FILE_TYPES[posix.extname(path).slice(1).toLowerCase()] ?? DEFAULT_FILE_TYPE;

export const projectFile = (path: string) => {
  const relative = posix.relative(
    PROJECT_DIR,
    posix.resolve(PROJECT_DIR, path.trim()),
  );

  return relative === "" || relative.startsWith("..") ? undefined : relative;
};

export const orderProblems = (orders: ResearchOrder[], rows: LedgerRow[]) => {
  const ids = orders.map(({ id }) => id);

  const repeated = [
    ...new Set(ids.filter((id, index) => ids.indexOf(id) !== index)),
  ];

  return [
    ...repeated.map(
      (id) =>
        `Two orders are named ${id}. Give each researcher its own id, since each writes to notes/<id>/`,
    ),
    ...orders.flatMap(({ id, rows: asked }) =>
      asked
        .filter((rowId) => !rows.some((row) => row.id === rowId))
        .map(
          (rowId) =>
            `Order ${id} names ${rowId}, which isn't a row of the ledger`,
        ),
    ),
  ];
};

export const filesToDeliver = (asked: string[], required: string[]) => [
  ...required,
  ...asked.filter((path) => !required.includes(projectFile(path) ?? "")),
];

export const holdsDeliverable = (files: string[], extension: string) =>
  files.some(
    (file) =>
      file.startsWith("out/") &&
      posix.extname(file).toLowerCase() === `.${extension}`,
  );

export const missingDeliverable = ({
  name,
}: DeliverableGuide): UndeliveredFile => ({
  file: `${name.charAt(0).toUpperCase()}${name.slice(1)}`,
  problem:
    "The requester asked for one, and none is among the files to deliver",
});

export const misnamedFiles = (asked: string[]): UndeliveredFile[] => {
  const files = asked.map(projectFile);

  const names = files.map((file) =>
    file === undefined ? undefined : posix.basename(file),
  );

  return asked.flatMap((path, index) => {
    const file = files[index];

    if (file === undefined)
      return [{ file: path, problem: "It is outside the project" }];

    if (names[index] === PROJECT_PACK_NAME)
      return [{ file, problem: "The project is packed and delivered for you" }];

    if (names.indexOf(names[index]) !== index)
      return [
        {
          file,
          problem: "Another file to deliver has the same name. Rename one",
        },
      ];

    return [];
  });
};

export const latestOutcomes = (
  earlier: ResearcherOutcome[],
  latest: ResearcherOutcome[],
) => [
  ...earlier.filter(({ id }) => !latest.some((outcome) => outcome.id === id)),
  ...latest,
];

export const outcomeStanding = ({
  submitted,
  cited,
  error,
}: ResearcherOutcome) => {
  if (error !== undefined)
    return `It stopped on an error, so its notes are unfinished and unchecked: ${error}`;

  if (!submitted)
    return "It ran out of steps or time before handing its notes in, so they are unfinished and unchecked.";

  return cited
    ? "Its notes were handed in, and their citations hold."
    : "Its notes were handed in with citations that don't hold. Check each before you rely on it.";
};

export const brokenRemarks = (remarks: Remark[]) =>
  remarks.filter(({ broken }) => broken);

export const citationProblems = (output: string) => {
  const lines = output.split("\n").filter((line) => line.trim().length > 0);

  const listed = lines
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2));

  return listed.length === 0 ? lines : listed;
};

/**
 * Writes the section a delivered report ends with when it went out with something the checks found
 * still wrong, so its reader knows what not to rely on.
 *
 * @param report The rendered report.
 * @param rows The ledger's rows, as the last review left them.
 * @param conceded The rows the director said no source could answer, each with why.
 * @param standing What the last finish found that wasn't put right.
 * @return The section in Markdown, or undefined when the report stands as it is.
 */
export const reviewNotes = (
  report: string,
  rows: LedgerRow[],
  conceded: Concession[],
  standing: Standing,
) => {
  const lines = [
    ...unmetRows(rows).map(({ id, text, verdict, note }) => {
      const reason = conceded.find(
        (concession) => concession.id === id,
      )?.reason;

      const found =
        verdict === "open"
          ? "It wasn't reviewed."
          : (note ?? "The review found it unanswered.");

      return `- **${text}** (${id}): ${found}${reason ? ` The researchers' account: ${reason}` : ""}`;
    }),
    ...standing.citationProblems.map(
      (problem) => `- The citation check found: ${problem}`,
    ),
    ...(report.includes(UNVERIFIED_MARK)
      ? [
          `- Each citation that didn't stand against its source is marked ${UNVERIFIED_MARK} where it was.`,
        ]
      : []),
    ...(standing.reviewError === undefined
      ? []
      : [
          `- The report couldn't be reviewed before delivery: ${standing.reviewError}`,
        ]),
    ...standing.undelivered.map(
      ({ file, problem }) => `- ${file} wasn't delivered. ${problem}.`,
    ),
  ];

  return lines.length === 0
    ? undefined
    : [
        "## Review notes",
        "",
        "This report was checked before delivery. What the check found and wasn't put right:",
        "",
        ...lines,
      ].join("\n");
};
