import type { IncomingTask } from "@agentjam/sdk";
import { z } from "zod";
import { accountInputSchema } from "../auth/types.js";
import { emailEventDataSchema, type EmailEventData } from "../events/types.js";
import { GMAIL_SYSTEM_LABEL_NAMES } from "../mail/constants.js";
import { MAX_CATEGORIES, MAX_LABEL_CHARACTERS } from "./constants.js";

export const categorySchema = z.object({
  label: z
    .string()
    .trim()
    .min(1)
    .max(MAX_LABEL_CHARACTERS)
    .refine(
      (label) => !GMAIL_SYSTEM_LABEL_NAMES.includes(label.toUpperCase()),
      "Name the label something other than a system label such as INBOX or STARRED",
    )
    .describe(
      "The name of the label to apply, which can't be a system label such as INBOX, STARRED or SPAM",
    ),
  description: z
    .string()
    .min(1)
    .describe("Which emails belong in the category"),
});

export const categorizeInputSchema = accountInputSchema.extend({
  categories: z
    .array(categorySchema)
    .min(1)
    .max(MAX_CATEGORIES)
    .refine(
      (categories) =>
        new Set(categories.map(({ label }) => label.toLowerCase())).size ===
        categories.length,
      "Give each category its own label",
    )
    .describe("The categories to sort emails into, each with its own label"),
});

export type Category = z.infer<typeof categorySchema>;

export type CategorizeInput = z.infer<typeof categorizeInputSchema>;

/** A run of Categorize Emails, with the schedule's categories and the email whose event started it. */
export type CategorizeTask = IncomingTask<
  CategorizeInput,
  { data: EmailEventData }
>;

export const categorizedEmailSchema = emailEventDataSchema.extend({
  labels: z.array(z.string()),
});

export type CategorizedEmail = z.infer<typeof categorizedEmailSchema>;

/** The token usage OpenAI's Decisions API reports for one decision, which has no cache or reasoning details. */
export interface DecisionUsage {
  inputTokens: number | undefined;
  outputTokens: number | undefined;
  totalTokens: number | undefined;
}
