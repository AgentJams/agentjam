import { z } from "zod";

export const offerSchema = z.object({
  skill: z
    .enum(["monitor", "digest"])
    .describe(
      "monitor for values that pages publish, such as a price or a status. digest for a topic where news keeps coming",
    ),
  cron: z
    .string()
    .describe(
      'A five-field cron expression for how often it should run, such as "0 9 * * *" for every morning',
    ),
  urls: z
    .array(z.string())
    .describe(
      "For a monitor, the pages to watch, each the address of a source saved in this project. Empty for a digest",
    ),
  watch: z
    .string()
    .describe(
      "One sentence. For a monitor, the values each report should give. For a digest, what to keep up with, as the requester would ask for it",
    ),
});

/** A schedule the director proposes the requester sets up, which the report ends by offering. */
export type Offer = z.infer<typeof offerSchema>;

export const sourceIndexSchema = z.object({
  sources: z.array(z.object({ url: z.string() })),
});
