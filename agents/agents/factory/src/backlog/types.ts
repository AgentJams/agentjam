import { modelChoiceSchema } from "@agentjam/lib-models";
import type { Agent, IncomingTask } from "@agentjam/sdk";
import type { LanguageModel } from "ai";
import { z } from "zod";
import { REPOSITORY_PATTERN } from "../github/constants.js";
import type { GitHubIssue } from "../github/types.js";
import type { BACKLOG_OUTCOMES } from "./constants.js";
import {
  DEFAULT_BACKLOG_FIXES,
  DEFAULT_BACKLOG_INVESTIGATIONS,
  DEFAULT_BACKLOG_ISSUES,
  MAX_BACKLOG_FIXES,
  MAX_BACKLOG_INVESTIGATIONS,
  MAX_BACKLOG_ISSUES,
} from "./constants.js";

export const backlogInputSchema = z.object({
  repository: z
    .string()
    .regex(REPOSITORY_PATTERN)
    .describe(
      "The GitHub repository whose open issues to triage, as owner/name",
    ),
  maxIssues: z
    .number()
    .int()
    .min(1)
    .max(MAX_BACKLOG_ISSUES)
    .default(DEFAULT_BACKLOG_ISSUES)
    .describe("How many issues one run triages, the newest untriaged first"),
  maxInvestigations: z
    .number()
    .int()
    .min(0)
    .max(MAX_BACKLOG_INVESTIGATIONS)
    .default(DEFAULT_BACKLOG_INVESTIGATIONS)
    .describe(
      "How many unclear bugs one run asks the coder to reproduce. 0 asks for none",
    ),
  maxFixes: z
    .number()
    .int()
    .min(0)
    .max(MAX_BACKLOG_FIXES)
    .default(DEFAULT_BACKLOG_FIXES)
    .describe("How many fixes one run starts. 0 starts none"),
  fixLabel: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Only issues carrying this label are sent to a fix, so a maintainer decides which may be. Without " +
        "it, any issue the triage finds clear and easy may be",
    ),
  baseBranch: z
    .string()
    .min(1)
    .optional()
    .describe(
      "The branch to investigate and open pull requests against, which defaults to the repository's default branch",
    ),
  draft: z
    .boolean()
    .default(false)
    .describe("Whether pull requests open as drafts"),
  ...modelChoiceSchema().shape,
});

export type BacklogInput = z.output<typeof backlogInputSchema>;

export type BacklogOutcome = (typeof BACKLOG_OUTCOMES)[number];

/** Whose backlog a run triages. */
export interface BacklogScope {
  principal: string;
  repository: string;
}

export const issueClassificationSchema = z.object({
  number: z.number().int().describe("The issue's number"),
  kind: z
    .enum(["bug", "feature", "question", "chore"])
    .describe(
      "bug for something broken, feature for a new capability, question for a request for help, and chore " +
        "for upkeep such as a dependency bump or a typo",
    ),
  clarity: z
    .enum(["clear", "unclear"])
    .describe(
      "unclear when the issue can't be acted on as written: a bug with no steps, no error and no expected " +
        "behaviour, or a request that doesn't say what should change",
    ),
  effort: z
    .enum(["easy", "moderate", "hard"])
    .describe(
      "easy only when one small, well-understood change in one place resolves it, with no design decision",
    ),
  labels: z
    .array(z.string())
    .describe("Which of the repository's labels fit, by their exact names"),
  duplicateOf: z
    .number()
    .int()
    .nullable()
    .describe(
      "The number of another issue in this list that reports the same problem, or null",
    ),
  reason: z.string().describe("Why, in one sentence"),
});

export type IssueClassification = z.infer<typeof issueClassificationSchema>;

export const backlogClassificationSchema = z.object({
  issues: z.array(issueClassificationSchema),
});

export type BacklogClassification = z.infer<typeof backlogClassificationSchema>;

/** What one run of Triage Backlog works with. */
export interface BacklogRun {
  model: LanguageModel;
  task: IncomingTask;
  agent: Agent;
  token: string;
  scope: BacklogScope;
  input: BacklogInput;
  /** The names of the labels the repository has. */
  labels: string[];
}

/** What a run did with one issue, for the report. */
export interface TriagedIssue {
  issue: GitHubIssue;
  outcome: BacklogOutcome;
  /** What was found and done, each a sentence. */
  notes: string[];
}

/** An issue with the hash of the stack trace in its body, when it has one. */
export interface FingerprintedIssue {
  issue: GitHubIssue;
  fingerprint: string | undefined;
}
