import { z } from "zod";
import { ROW_PREFIX } from "./constants.js";
import {
  ledgerRowSchema,
  requirementsSchema,
  type Acceptance,
  type JudgedRow,
  type LedgerAmendment,
  type LedgerChanges,
  type LedgerFinding,
  type LedgerRow,
  type Requirements,
} from "./types.js";

const rowNumber = ({ id }: Pick<LedgerRow, "id">) =>
  Number(/\d+$/.exec(id)?.[0] ?? 0);

export const openRows = (texts: string[], from = 1): LedgerRow[] =>
  texts.map((text, index) => ({
    id: `${ROW_PREFIX}${from + index}`,
    text,
    verdict: "open",
    note: null,
  }));

export const seededRows = ({ rows }: Requirements): LedgerRow[] =>
  rows.map(({ id, text }) => ({ id, text, verdict: "open", note: null }));

export const judgeRows = <Row extends JudgedRow>(
  rows: Row[],
  findings: LedgerFinding[],
): Row[] =>
  rows.map((row) => {
    const finding = findings.find(({ id }) => id === row.id);

    return finding
      ? {
          ...row,
          verdict: finding.pass ? "pass" : "fail",
          note: finding.note.trim() || null,
        }
      : row;
  });

export const unmetRows = <Row extends JudgedRow>(rows: Row[]) =>
  rows.filter(({ verdict }) => verdict !== "pass");

export const reopenRows = <Row extends JudgedRow>(
  rows: Row[],
  stale: string[],
): Row[] =>
  rows.map((row) =>
    stale.includes(row.id) && row.verdict !== "open"
      ? { ...row, verdict: "open", note: null }
      : row,
  );

export const amendRows = (
  rows: LedgerRow[],
  { added, retired }: LedgerAmendment,
): LedgerRow[] => [
  // INVARIANT: the rows that stay keep their ids, verdicts and notes.
  ...rows.filter(({ id }) => !retired.includes(id)),
  ...openRows(added, Math.max(0, ...rows.map(rowNumber)) + 1),
];

export const ledgerChanges = <Row extends Pick<LedgerRow, "id">>(
  before: Row[],
  after: Row[],
): LedgerChanges<Row> => ({
  added: after.filter(({ id }) => !before.some((row) => row.id === id)),
  retired: before.filter(({ id }) => !after.some((row) => row.id === id)),
});

export const ledgerLines = (rows: LedgerRow[]) =>
  rows.map(
    ({ id, verdict, text, note }) =>
      `${id} [${verdict}] ${text}${note ? `; note: ${note}` : ""}`,
  );

export const ledgerJson = (rows: LedgerRow[]) =>
  `${JSON.stringify({ rows }, null, 1)}\n`;

export const ledgerFromJson = (text: string): LedgerRow[] | undefined => {
  try {
    const json: unknown = JSON.parse(text);
    const judged = z.object({ rows: z.array(ledgerRowSchema) }).safeParse(json);

    return judged.success
      ? judged.data.rows
      : seededRows(requirementsSchema.parse(json));
  } catch {
    return undefined;
  }
};

export const acceptanceOf = (rows: LedgerRow[]): Acceptance => ({
  rows: rows.map(({ id, verdict, note }) => ({
    id,
    met: verdict === "pass",
    reason: note ?? (verdict === "open" ? "It was not judged." : ""),
  })),
});
