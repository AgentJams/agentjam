import { z } from "zod";

export const webhookEventSchema = z.object({
  event: z.string(),
  action: z.string().nullable(),
  repositoryId: z.number(),
  payload: z.object({
    pull_request: z.object({ number: z.number() }).optional(),
    label: z.object({ name: z.string() }).optional(),
  }),
});
