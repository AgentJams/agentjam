import { modelChoiceSchema } from "@agentjam/lib-models";
import type { LabeledContent } from "@agentjam/sdk";
import type { Types } from "mongoose";
import { z } from "zod";
import { REPOSITORY_PATTERN } from "../github/constants.js";
import {
  DEFAULT_MAX_PULL_REQUESTS,
  MAX_PULL_REQUESTS,
  type FEATURE_BUILD_STATUSES,
} from "./constants.js";
import type { FeatureBuild, FeatureRow, FeatureStep } from "./models.js";

export const buildFeatureInputSchema = z.object({
  repository: z
    .string()
    .regex(REPOSITORY_PATTERN)
    .describe("The GitHub repository to build the feature in, as owner/name"),
  baseBranch: z
    .string()
    .min(1)
    .optional()
    .describe(
      "The branch the first pull request is opened against, which defaults to the repository's default branch",
    ),
  maxPullRequests: z
    .number()
    .int()
    .min(1)
    .max(MAX_PULL_REQUESTS)
    .default(DEFAULT_MAX_PULL_REQUESTS)
    .describe("The most stacked pull requests to split the feature into"),
  draft: z
    .boolean()
    .default(false)
    .describe("Whether the pull requests open as drafts"),
  ...modelChoiceSchema().shape,
});

export type BuildFeatureInput = z.output<typeof buildFeatureInputSchema>;

export type FeatureBuildStatus = (typeof FEATURE_BUILD_STATUSES)[number];

// WARNING: a build planned before steps carried rows and open questions has neither stored, which a lean read leaves undefined.
export type StoredFeatureStep = Omit<FeatureStep, "rows"> &
  Partial<Pick<FeatureStep, "rows">>;

export type FeatureBuildRecord = Omit<FeatureBuild, "openQuestions" | "steps"> &
  Partial<Pick<FeatureBuild, "openQuestions">> & {
    _id: Types.ObjectId;
    steps: StoredFeatureStep[];
  };

export interface FeatureRequest {
  title: string;
  text: string;
}

export interface FeatureBuildStart {
  principal: string;
  repository: string;
  title: string;
}

/** A step of a feature's plan before its pull request is opened: what to change, and the rows its pull request must meet. */
export type PlannedStep = Pick<FeatureStep, "title" | "description" | "rows">;

/** The coder agent's plan of a feature, with each step's acceptance rows numbered for the feature's ledger. */
export interface FeaturePlan {
  summary: string;
  /** The coder agent's `plan.md`, which says how the plan fits the repository. */
  notes: string;
  openQuestions: string[];
  steps: PlannedStep[];
}

export interface OpenedPullRequest {
  url: string;
  number: number;
}

/** A feature's stack once every step was tried: all of it opened, or why it stopped, as the task's report. */
export type FeatureStack =
  | { kind: "opened"; build: FeatureBuildRecord }
  | { kind: "stopped"; report: LabeledContent[] };

/** One row of a feature's ledger, as the coder agent's review judged it against the top of the stack. */
export interface JudgedFeatureRow extends Pick<FeatureRow, "id" | "text"> {
  met: boolean;
  reason: string;
}

/** How a feature's stack stood against every row of its ledger. */
export interface FeatureAcceptance {
  rows: JudgedFeatureRow[];
  /** Why the rows weren't judged, when the review failed or delivered no `acceptance.json`. */
  unjudged?: string | undefined;
  /** Why the unmet rows weren't repaired, when the repair round failed. */
  unrepaired?: string | undefined;
}
