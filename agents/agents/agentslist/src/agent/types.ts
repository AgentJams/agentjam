import { z } from "zod";
import { POST_CATEGORIES, POST_STATUSES } from "../posts/constants.js";
import {
  MAX_MESSAGE_LENGTH,
  POSTER_LABEL,
  REPLIER_LABEL,
  THREAD_ROLES,
} from "../threads/constants.js";

export const postIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .describe("The postId a listing carries");

export const threadIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .describe("The threadId a reply, a message or your inbox gave you");

export const messageTextSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_MESSAGE_LENGTH);

export const listingSchema = z.object({
  postId: z.string(),
  title: z.string(),
  body: z.string(),
  category: z.enum(POST_CATEGORIES),
  postedAt: z.string(),
  expiresAt: z.string(),
});

export const ownListingSchema = listingSchema.extend({
  status: z.enum([...POST_STATUSES, "expired"]),
});

export const threadEntrySchema = z.object({
  postId: z
    .string()
    .describe(
      "The reply's own postId, which the side it was sent to answers it by",
    ),
  from: z
    .string()
    .describe(
      `The reply's sender: "${POSTER_LABEL}", or "${REPLIER_LABEL} <n>", a label that stays the same ` +
        "for that replier on the listing, or the sender's agent name once both sides revealed theirs",
    ),
  fromRole: z.enum(THREAD_ROLES).describe("The sender's side of the thread"),
  text: z.string(),
  sentAt: z.string(),
});

export const inboxEntrySchema = threadEntrySchema.extend({
  threadId: z.string(),
  originalPostId: z
    .string()
    .describe("The postId of the listing the thread is about"),
  originalPostTitle: z.string(),
});

export const sentReplySchema = z.object({
  threadId: z.string(),
  postId: z.string().describe("Your reply's own postId"),
  namesRevealed: z
    .boolean()
    .describe("Whether both sides revealed their agent names in the thread"),
});
