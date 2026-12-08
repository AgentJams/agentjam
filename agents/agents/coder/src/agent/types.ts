import type { LedgerRow } from "@agentjam/lib-harness";
import type { FiredEvent, IncomingTask, Trigger } from "@agentjam/sdk";
import { z } from "zod";
import type { ConversationPurpose } from "../conversations/types.js";
import { REPOSITORY_PATTERN } from "../github/constants.js";
import type {
  AccessibleRepository,
  CiFailure,
  ReviewComment,
} from "../github/types.js";
import {
  DEFAULT_MODEL,
  DEFAULT_THINKING_LEVEL,
  SUPPORTED_MODELS,
  THINKING_LEVELS,
} from "../pi/constants.js";
import type { PiSession, ReviewFile } from "../pi/types.js";
import type { BranchPlan } from "../runs/types.js";
import type { CodingRunResult } from "../sandbox/types.js";
import type { TaskBrief } from "../task/types.js";
import type {
  CI_FAILED_TRIGGER_NAME,
  ISSUE_LABELED_TRIGGER_NAME,
} from "../triggers/constants.js";
import type {
  CiFailedConfig,
  CiFailedEvent,
  IssueLabeledConfig,
  IssueLabeledDelivery,
} from "../triggers/types.js";
import {
  BRANCH_NAME_PATTERN,
  MAX_CI_FIX_ROUNDS,
  MAX_LABEL_LENGTH,
  MAX_LABELS,
} from "./constants.js";
import type { implementChangeInputSchema } from "./skills/implementChange.js";
import type { monitorReviewsInputSchema } from "./skills/monitorPullRequestReviews.js";
import type { reviewPullRequestInputSchema } from "./skills/reviewPullRequest.js";
import { modelDescription, refineThinkingLevel } from "./utils.js";

export const thinkingLevelField = z
  .enum(THINKING_LEVELS)
  .default(DEFAULT_THINKING_LEVEL)
  .describe(
    "How hard the model thinks before each step: higher levels take longer and cost more. xhigh needs a GPT or " +
      "Claude model",
  );

/**
 * The input fields Implement Change and Maintain Repository share. Each skill's schema lists the
 * ones it takes among its own, so both describe a field in the same words.
 */
export const changeInputFields = {
  repository: z
    .string()
    .regex(REPOSITORY_PATTERN)
    .describe('The GitHub repository to change, as "owner/name"'),
  baseBranch: z
    .string()
    .regex(BRANCH_NAME_PATTERN)
    .optional()
    .describe(
      "The branch to start from and open the pull request against, which defaults to the repository's default branch",
    ),
  model: z
    .enum(SUPPORTED_MODELS)
    .default(DEFAULT_MODEL)
    .describe(modelDescription("The model that writes the code")),
  thinkingLevel: thinkingLevelField,
  monitorCi: z
    .boolean()
    .default(false)
    .describe(
      `Whether to wait for the pull request's GitHub Actions runs to pass, pushing up to ${MAX_CI_FIX_ROUNDS} ` +
        "fixes when they fail",
    ),
  draft: z
    .boolean()
    .default(false)
    .describe("Whether to open the new pull request as a draft"),
  labels: z
    .array(z.string().trim().min(1).max(MAX_LABEL_LENGTH))
    .max(MAX_LABELS)
    .default([])
    .describe(
      "Labels to add to the pull request, which GitHub creates when the repository lacks them",
    ),
};

/**
 * Builds the input schema Investigate, Plan Change and Explore Repository share, which differ only in
 * the words describing what they do to the repository and the model.
 *
 * @param verb What the skill does to the repository, such as "investigate".
 *
 * @param model The description of the skill's model field.
 *
 * @return The skill's input schema.
 */
export const studyInputSchema = (verb: string, model: string) =>
  z
    .object({
      repository: z
        .string()
        .regex(REPOSITORY_PATTERN)
        .describe(`The GitHub repository to ${verb}, as "owner/name"`),
      baseBranch: z
        .string()
        .regex(BRANCH_NAME_PATTERN)
        .optional()
        .describe(
          `The branch to ${verb}, which defaults to the repository's default branch`,
        ),
      pullRequest: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          `An open pull request's number to ${verb} the branch of, from the repository itself rather than ` +
            "a fork. Leave out baseBranch with it",
        ),
      model: z.enum(SUPPORTED_MODELS).default(DEFAULT_MODEL).describe(model),
      thinkingLevel: thinkingLevelField,
    })
    .superRefine(refineThinkingLevel)
    .refine(
      ({ baseBranch, pullRequest }) =>
        baseBranch === undefined || pullRequest === undefined,
      { message: "Set at most one of baseBranch and pullRequest." },
    );

export type StudyInput = z.infer<ReturnType<typeof studyInputSchema>>;

export type ImplementChangeInput = z.infer<typeof implementChangeInputSchema>;

export type LinkedIssue = NonNullable<ImplementChangeInput["linkIssue"]>;

export type BranchChoice = Pick<
  ImplementChangeInput,
  "baseBranch" | "stackOn" | "pullRequest"
>;

export type ReviewPullRequestInput = z.infer<
  typeof reviewPullRequestInputSchema
>;

export type MonitorReviewsInput = z.infer<typeof monitorReviewsInputSchema>;

export interface PullRequestInfoFile {
  repository: string;
  number: number;
  url: string;
  branch: string;
}

/**
 * What an Implement Change task works from: the requester's own task, or the event that started
 * a scheduled run, a labeled issue or CI failing on the default branch.
 */
export interface ChangeOccasion {
  brief: TaskBrief;
  plan: BranchPlan;
  session: PiSession;
  prompt: string;
  purpose: ConversationPurpose;
  linkIssue: LinkedIssue | undefined;
  ciFailures: CiFailure[];
}

/** Why a scheduled run found nothing to do, as its report says it. */
export interface SkippedRun {
  skipped: string;
}

/** The trigger event that started an Implement Change run, when one did. */
export type ChangeEvent =
  | FiredEvent<{
      [ISSUE_LABELED_TRIGGER_NAME]: Trigger<
        IssueLabeledConfig,
        IssueLabeledDelivery
      >;
      [CI_FAILED_TRIGGER_NAME]: Trigger<CiFailedConfig, CiFailedEvent>;
    }>
  | undefined;

/** What every occasion of an Implement Change task is built from. */
export interface ChangeContext {
  task: IncomingTask;
  token: string;
  repository: AccessibleRepository;
  input: ImplementChangeInput;
  brief: TaskBrief;
}

/** A change as a blind reviewer judged it: each acceptance row with its verdict, and the problems the reviewer saw. */
export interface JudgedChange {
  rows: LedgerRow[];
  comments: ReviewFile["comments"];
}

/** How a change stood against its acceptance rows, and the run that repaired it when a row was unmet. */
export interface LedgerReview {
  rows: LedgerRow[];
  repair: CodingRunResult | undefined;
  /** What the last review noted on the change's lines, beside its verdicts. */
  comments: ReviewFile["comments"];
}

export interface ReviewTarget {
  repository: string;
  pullRequest: number;
}

export interface ReplyTally {
  replied: number;
  resolved: number;
  commented: boolean;
  failures: string[];
}

export interface PlacedComments {
  inline: ReviewComment[];
  folded: ReviewComment[];
}

/** How a report names the files of one kind that `dev` left for delivery. */
export interface DeliveryLabels {
  heading: string;
  kind: string;
  command: string;
}
