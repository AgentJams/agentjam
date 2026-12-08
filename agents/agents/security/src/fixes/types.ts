import type { SupportedModel } from "@agentjam/lib-models";
import { z } from "zod";
import type { MergedChanges } from "../github/types.js";
import type { CodeFinding } from "../whitebox/types.js";

export const fixAssessmentSchema = z.object({
  fixable: z
    .boolean()
    .describe(
      "Whether the report has a bug or vulnerability that a change to the website's code could fix",
    ),
  reason: z.string().describe("Why, in one sentence"),
});

export type FixAssessment = z.infer<typeof fixAssessmentSchema>;

export interface FixRequest {
  report: string;
  changes: MergedChanges;
  model: SupportedModel;
}

/** A code review's confirmed findings, and the branch of the repository their fixes go to. */
export interface ReviewFixRequest {
  /** The findings the blind reviewer confirmed. With none, there is nothing to fix. */
  findings: CodeFinding[];
  repository: string;
  baseBranch: string;
  model: SupportedModel;
}

/** Where a fix's pull request is opened, and the model the coder agent opens it on. */
export type FixTarget = Pick<
  ReviewFixRequest,
  "repository" | "baseBranch" | "model"
>;
