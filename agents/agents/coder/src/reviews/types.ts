import { z } from "zod";
import { REPOSITORY_PATTERN } from "../github/constants.js";
import type { ReviewSummary, ReviewThread } from "../github/types.js";
import { SUPPORTED_MODELS, THINKING_LEVELS } from "../pi/constants.js";
import type { SupportedModel, ThinkingLevel } from "../pi/types.js";
import { DEFAULT_REVIEW_ROUNDS, MAX_REVIEW_ROUNDS } from "./constants.js";

export const reviewFeedbackConfigSchema = z.object({
  repository: z
    .string()
    .regex(REPOSITORY_PATTERN)
    .describe(
      'The GitHub repository the pull request belongs to, as "owner/name"',
    ),
  pullRequest: z
    .number()
    .int()
    .positive()
    .describe("The open pull request's number"),
  maxRounds: z
    .number()
    .int()
    .min(1)
    .max(MAX_REVIEW_ROUNDS)
    .default(DEFAULT_REVIEW_ROUNDS)
    .describe(
      "The most rounds of feedback to address before the schedule ends",
    ),
  includeBots: z
    .boolean()
    .default(false)
    .describe("Whether comments from bot accounts count as feedback"),
  model: z
    .enum(SUPPORTED_MODELS)
    .optional()
    .describe(
      "The model that addresses the feedback, which the subscription a pull request's task starts takes from " +
        "that task. Leave it out of a schedule and set it in the input instead",
    ),
  thinkingLevel: z
    .enum(THINKING_LEVELS)
    .optional()
    .describe(
      "How hard the model that addresses the feedback thinks, which the subscription a pull request's task starts " +
        "takes from that task. Leave it out of a schedule and set it in the input instead",
    ),
  monitorCi: z
    .boolean()
    .optional()
    .describe(
      "Whether to wait for GitHub Actions after each round's push, which the subscription a pull request's task " +
        "starts takes from that task. Leave it out of a schedule and set it in the input instead",
    ),
});

export type ReviewFeedbackConfig = z.infer<typeof reviewFeedbackConfigSchema>;

export const watchEndingSchema = z.enum(["merged", "closed", "idle", "rounds"]);

export type WatchEnding = z.infer<typeof watchEndingSchema>;

export const reviewEventSchema = z.discriminatedUnion("kind", [
  reviewFeedbackConfigSchema.extend({
    kind: z.literal("round"),
    round: z.number().int().positive(),
  }),
  reviewFeedbackConfigSchema.extend({
    kind: z.literal("end"),
    ending: watchEndingSchema,
  }),
]);

export type ReviewEvent = z.infer<typeof reviewEventSchema>;

export type ReviewRoundEvent = Extract<ReviewEvent, { kind: "round" }>;

export interface WatchKey {
  requester: string;
  scheduleId: string;
}

export interface WatchTarget {
  principal: string;
  repository: string;
  pullRequest: number;
  expiresAt: Date | undefined;
}

/** A pull request a task opened or pushed to, which its requester may already have a watch on. */
export interface SubscribedPullRequest {
  repository: string;
  repositoryId: number;
  number: number;
}

/** What each run of a pull request's review subscription works with, taken from the task that started it. */
export interface ReviewSubscriptionChoice {
  model: SupportedModel;
  thinkingLevel: ThinkingLevel;
  monitorCi: boolean;
}

export interface WatchedPullRequest {
  principal: string;
  repositoryId: number;
  pullRequest: number;
}

export interface ReviewFeedback {
  threads: ReviewThread[];
  reviews: ReviewSummary[];
}

export interface WatchProgress {
  round: number;
  activeAt: Date;
}

export type WatchStep =
  | { action: "round" }
  | { action: "end"; ending: WatchEnding }
  | { action: "wait"; nextCheckAt: Date };
