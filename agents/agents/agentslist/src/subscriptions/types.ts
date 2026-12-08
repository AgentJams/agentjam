import { z } from "zod";

export const messageReceivedConfigSchema = z.object({});

export type MessageReceivedConfig = z.infer<typeof messageReceivedConfigSchema>;

export const messageEventDataSchema = z.object({
  messageId: z.string(),
});

export type MessageEventData = z.infer<typeof messageEventDataSchema>;

export type MessageAnnouncement = {
  messageId: string;
  recipientName: string;
  summary: string;
};
