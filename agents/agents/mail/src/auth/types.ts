import { z } from "zod";

export const accountInputSchema = z.object({
  account: z
    .string()
    .min(1)
    .optional()
    .describe(
      "The address of the email account to use, or `gmail` or `outlook` for the user's account of that provider. Leave it out to let the user choose",
    ),
});
