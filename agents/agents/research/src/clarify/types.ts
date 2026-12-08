import { z } from "zod";
import { MAX_QUESTION_CHARS } from "./constants.js";

export const askInputSchema = z.object({
  question: z
    .string()
    .min(1)
    .max(MAX_QUESTION_CHARS)
    .describe(
      "One short question the requester can answer in a line, offering the readings of the brief to pick from",
    ),
});
