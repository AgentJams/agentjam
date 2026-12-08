import type { Acceptance } from "@agentjam/lib-harness";
import type { SupportedModel } from "@agentjam/lib-models";
import type { JsonObject, LabeledContent, OutgoingTask } from "@agentjam/sdk";
import { z } from "zod";

export const confidenceSchema = z.enum(["low", "medium", "high"]);

export type Confidence = z.infer<typeof confidenceSchema>;

export const investigationSchema = z.object({
  realBug: z.boolean(),
  rootCause: z.string(),
  confidence: confidenceSchema,
  suggestedFix: z.string(),
  files: z.array(z.string()),
});

export type Investigation = z.infer<typeof investigationSchema>;

// INVARIANT: these types mirror the inputs of the coder agent's skills, which Investigate, Plan
// Change and Explore Repository share.
export type InvestigateInput = {
  repository: string;
  model: SupportedModel;
  baseBranch?: string;
  pullRequest?: number;
};

export type PlanChangeInput = InvestigateInput;

export type ExploreRepositoryInput = InvestigateInput;

export type LinkedIssue = {
  url: string;
  closes: boolean;
};

export type ImplementChangeInput = {
  repository: string;
  model: SupportedModel;
  baseBranch?: string;
  stackOn?: number;
  pullRequest?: number;
  draft?: boolean;
  labels?: string[];
  linkIssue?: LinkedIssue;
  /** Whether the coder waits for the pull request's CI and pushes fixes when it fails. */
  monitorCi?: boolean;
  /** The id of a finished Investigate task on the same repository, whose session the coder carries on from. */
  continueFrom?: string;
};

export type ReviewPullRequestInput = {
  repository: string;
  model: SupportedModel;
  pullRequest: number;
};

/** The coder agent's `plan.json`, which Plan Change delivers. */
export const changePlanSchema = z.object({
  summary: z.string(),
  steps: z.array(
    z.object({
      title: z.string(),
      description: z.string(),
      acceptance: z.array(z.string()),
    }),
  ),
  openQuestions: z.array(z.string()),
});

export type ChangePlan = z.infer<typeof changePlanSchema>;

export interface CoderInvestigation {
  investigation: Investigation;
  report: string;
  /** The coder task's id, which Implement Change continues from. */
  taskId: string;
}

export interface CoderPullRequest {
  report: string;
  url: string | undefined;
  number: number | undefined;
}

export interface CoderPlan {
  plan: ChangePlan;
  report: string;
}

export interface CoderReview {
  report: string;
  /** How the pull request stood against each row of the ledger it was sent, when the coder judged them. */
  acceptance: Acceptance | undefined;
}

export interface CoderDelegation {
  idempotencyKey: string;
  collected: OutgoingTask[];
}

/** What a coder task is handed besides its text: the files attached to it, and how a resumed attempt finds it again. */
export interface CoderHandoff {
  attachments?: LabeledContent[] | undefined;
  delegation?: CoderDelegation | undefined;
}

export interface CoderProposal {
  skill: string;
  input: JsonObject;
  text: string;
}
