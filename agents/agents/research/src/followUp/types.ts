import { z } from "zod";
import { MAX_LEDGER_ROWS } from "../research/constants.js";

export const amendmentSchema = z.object({
  added: z
    .array(
      z
        .string()
        .describe(
          "One new sub-question in a sentence, specific enough that a reader can tell whether a report answers it",
        ),
    )
    .max(MAX_LEDGER_ROWS)
    .describe(
      "The sub-questions the follow-up adds. Empty when it only changes how the report is written",
    ),
  retired: z
    .array(z.string())
    .describe(
      "The ids of the earlier rows the follow-up withdraws or replaces. Empty when it keeps them all",
    ),
});

export type Amendment = z.infer<typeof amendmentSchema>;
