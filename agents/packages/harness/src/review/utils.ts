import type { LedgerFinding, LedgerRow } from "../ledger/types.js";
import type { Review, ReviewDraft } from "./types.js";

export const missingVerdicts = (
  { rows: judged }: ReviewDraft,
  rows: Pick<LedgerRow, "id">[],
) =>
  rows
    .filter(({ id }) => !judged.some((verdict) => verdict.id === id))
    .map(({ id }) => `The review has no verdict for ${id}`);

export const toReview = (
  { rows: judged, remarks }: ReviewDraft,
  rows: Pick<LedgerRow, "id">[],
): Review => ({
  findings: judged
    .filter(({ id }) => rows.some((row) => row.id === id))
    .map(({ id, seen, pass, note }): LedgerFinding => ({
      id,
      pass,
      note: [seen.trim(), pass ? "" : note.trim()].filter(Boolean).join(" "),
    })),
  remarks,
});
