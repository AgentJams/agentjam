import type { TriggerEvent } from "@agentjam/sdk";
import { z } from "zod";

export const emailReceivedConfigSchema = z.object({});

export type EmailReceivedConfig = z.infer<typeof emailReceivedConfigSchema>;

export const emailEventDataSchema = z.object({
  messageId: z.string(),
  from: z.string(),
  to: z.string(),
  subject: z.string(),
  date: z.string(),
  bodyText: z.string(),
});

export type EmailEventData = z.infer<typeof emailEventDataSchema>;

export type EmailReceivedEvent = TriggerEvent & { data: EmailEventData };
