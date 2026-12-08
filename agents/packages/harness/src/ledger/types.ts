import { z } from "zod";
import { VERDICTS } from "./constants.js";

export type Verdict = (typeof VERDICTS)[number];

/** One thing a task must do, tracked from the request to the evidence that the work does it. */
export const ledgerRowSchema = z.object({
  id: z.string(),
  text: z.string(),
  verdict: z.enum(VERDICTS),
  note: z.string().nullable(),
});

export type LedgerRow = z.infer<typeof ledgerRowSchema>;

/** What every ledger's rows share, whatever else an agent keeps on its own. */
export type JudgedRow = Pick<LedgerRow, "id" | "verdict" | "note">;

/** The rows another agent hands over in `ledger.json` for a task to be held to, before any is judged. */
export const requirementsSchema = z.object({
  rows: z.array(z.object({ id: z.string(), text: z.string() })),
});

export type Requirements = z.infer<typeof requirementsSchema>;

/** How a task's work stood against each row it was handed, as `acceptance.json` reports it. */
export const acceptanceSchema = z.object({
  rows: z.array(
    z.object({ id: z.string(), met: z.boolean(), reason: z.string() }),
  ),
});

export type Acceptance = z.infer<typeof acceptanceSchema>;

export interface LedgerFinding {
  id: string;
  pass: boolean;
  note: string;
}

/** What a later request changes of a ledger: the requirements it adds, and the ids of the rows it withdraws. */
export interface LedgerAmendment {
  added: string[];
  retired: string[];
}

/** The rows a later request added to a ledger and the rows it withdrew. */
export interface LedgerChanges<Row> {
  added: Row[];
  retired: Row[];
}
