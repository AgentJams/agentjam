import type { FinishGate } from "@agentjam/lib-harness";
import { z } from "zod";
import { MAX_ORDERS, RESEARCHER_ID } from "./constants.js";

export const researchInputSchema = z.object({
  orders: z
    .array(
      z.object({
        id: z
          .string()
          .regex(RESEARCHER_ID)
          .describe(
            "A short name for this researcher in lowercase letters, digits and dashes, such as pricing. Its notes go to notes/<id>/notes.md",
          ),
        rows: z
          .array(z.string())
          .min(1)
          .describe("The ids of the ledger rows it answers, such as r2"),
        brief: z
          .string()
          .describe(
            "What to find out, where to look first and what a good answer holds, written for someone who knows nothing else of the task",
          ),
      }),
    )
    .min(1)
    .max(MAX_ORDERS)
    .describe(
      "One order per researcher. They work side by side, so pass every order that is ready in one call",
    ),
});

export type ResearchOrder = z.infer<
  typeof researchInputSchema
>["orders"][number];

export const submitNotesInputSchema = z.object({
  summary: z
    .string()
    .describe(
      "What the notes establish and what they couldn't, in a sentence or two",
    ),
});

/** How one researcher's work ended: whether its notes were handed in and their citations hold, and the notes themselves. */
export interface ResearcherOutcome {
  id: string;
  rows: string[];
  steps: number;
  submitted: boolean;
  cited: boolean;
  summary: string | undefined;
  notes: string | undefined;
  error: string | undefined;
}

/** A researcher's hand-in as it stands while it works: how often it was refused, and what it said once accepted. */
export interface NotesGate {
  finish: FinishGate;
  cited: boolean;
  summary: string | undefined;
}
