import { z } from "zod";
import { REPOSITORY_PATTERN } from "../github/constants.js";
import type { AccessibleRepository, RepositoryRef } from "../github/types.js";
import {
  CI_POLL_INTERVAL_MINUTES,
  MAX_LABEL_LENGTH,
  MAX_POLL_INTERVAL_MINUTES,
  MIN_POLL_INTERVAL_MINUTES,
  type TRIGGER_NAMES,
} from "./constants.js";

export type TriggerName = (typeof TRIGGER_NAMES)[number];

/** The most runs a trigger starts for one principal on one repository, and how soon one subject, such as an issue, may start another. */
export interface TriggerLimit {
  perHour: number;
  perDay: number;
  subjectCooldownMs: number;
}

export interface FiringKey {
  trigger: TriggerName;
  principal: string;
  repositoryId: number;
}

export interface Firing extends FiringKey {
  subject: string;
}

export interface RecentFirings {
  lastHour: number;
  lastDay: number;
  subjectFiredAt: Date | undefined;
}

const repository = z.string().regex(REPOSITORY_PATTERN);

const pollIntervalMinutes = z
  .number()
  .int()
  .min(MIN_POLL_INTERVAL_MINUTES)
  .max(MAX_POLL_INTERVAL_MINUTES);

export const issueLabeledConfigSchema = z.object({
  repository: repository.describe(
    'The GitHub repository whose issues to watch, as "owner/name", the same one as the input\'s repository',
  ),
  label: z
    .string()
    .min(1)
    .max(MAX_LABEL_LENGTH)
    .describe(
      'The label that asks for a pull request, such as "agent". Pick one only maintainers add, since a run only works on the issue when an account that can push to the repository added it',
    ),
});

export type IssueLabeledConfig = z.infer<typeof issueLabeledConfigSchema>;

export const ciFailedConfigSchema = z.object({
  repository: repository.describe(
    'The GitHub repository whose default branch to watch, as "owner/name", the same one as the input\'s repository',
  ),
  pollIntervalMinutes: pollIntervalMinutes
    .default(CI_POLL_INTERVAL_MINUTES)
    .describe("How often to check the default branch's CI, in minutes"),
});

export type CiFailedConfig = z.infer<typeof ciFailedConfigSchema>;

// WARNING: a loose object, since the SDK hands `perform` only what this schema parses, and
// `readGitHubEvent` needs the whole delivery.
export const issueLabeledDeliverySchema = z.looseObject({
  event: z.literal("issues"),
  action: z.literal("labeled"),
});

export type IssueLabeledDelivery = z.infer<typeof issueLabeledDeliverySchema>;

export const issueLabeledEventSchema = issueLabeledDeliverySchema.extend({
  repository: z.string(),
  repositoryId: z.number(),
  sender: z.string(),
  payload: z.object({
    issue: z.object({ number: z.number().int().positive() }),
    label: z.object({ name: z.string() }),
  }),
});

/** An issue someone added a label to, as the GitHub webhook event of an `issue_labeled` run reports it. */
export interface LabeledIssue {
  repository: string;
  repositoryId: number;
  number: number;
  label: string;
  labeler: string;
}

export const ciFailedEventSchema = z.object({
  repository: z.string(),
  repositoryId: z.number(),
  branch: z.string(),
  sha: z.string(),
});

export type CiFailedEvent = z.infer<typeof ciFailedEventSchema>;

/** The default branch a `ci_failed` schedule watches, and whose limit its runs count against. */
export interface WatchedBranch {
  watermarkKey: string;
  principal: string;
  repository: AccessibleRepository;
  ref: RepositoryRef;
}
