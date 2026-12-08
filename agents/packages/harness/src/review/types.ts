import type { LanguageModel, UserContent } from "ai";
import { z } from "zod";
import type { BilledTask, Clock } from "../clock/types.js";
import type { DraftOutput } from "../draft/types.js";
import type { LedgerFinding, LedgerRow } from "../ledger/types.js";
import { MAX_REMARKS } from "./constants.js";

export const reviewSchema = z.object({
  rows: z
    .array(
      z.object({
        id: z.string().describe("The requirement's id"),
        seen: z
          .string()
          .describe("What the evidence shows of it, in a sentence"),
        pass: z
          .boolean()
          .describe(
            "Whether the work does what the requirement asks, judged only by the evidence",
          ),
        note: z
          .string()
          .describe(
            "When it fails, what is missing or wrong and what would fix it. Empty when it passes",
          ),
      }),
    )
    .describe("One verdict for every requirement given"),
  remarks: z
    .array(
      z.object({
        where: z.string().describe("Where in the work it shows"),
        issue: z.string().describe("What is wrong, and what would fix it"),
        broken: z
          .boolean()
          .describe(
            "Whether the requester would call it a mistake, rather than a matter of taste",
          ),
      }),
    )
    .max(MAX_REMARKS)
    .describe(
      "What is wrong apart from the requirements, the worst first. Empty when nothing is",
    ),
});

export type ReviewDraft = z.infer<typeof reviewSchema>;

export type Remark = ReviewDraft["remarks"][number];

export interface ReviewRequest {
  /** The `functionId` its model calls are traced under, `REVIEW_NAME` unless it says otherwise. */
  name?: string;
  model: LanguageModel;
  output: DraftOutput;
  /** Who the reviewer is and how it judges, ending with `outputNote` for `reviewSchema`. */
  instructions: string;
  /** Each requirement beside the evidence for it. INVARIANT: it holds nothing of how the work was made. */
  evidence: UserContent;
  rows: Pick<LedgerRow, "id">[];
  maxDrafts: number;
  signal: AbortSignal;
  task: BilledTask;
  clock: Clock | undefined;
}

export interface Review {
  findings: LedgerFinding[];
  remarks: Remark[];
}
