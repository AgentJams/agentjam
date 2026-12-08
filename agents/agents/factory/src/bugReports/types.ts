import { modelChoiceSchema } from "@agentjam/lib-models";
import { z } from "zod";
import { REPOSITORY_PATTERN } from "../github/constants.js";
import { logChoiceSchema } from "../logs/types.js";

export const bugReportInputSchema = z.object({
  repository: z
    .string()
    .regex(REPOSITORY_PATTERN)
    .describe("The GitHub repository the bug report is about, as owner/name"),
  baseBranch: z
    .string()
    .min(1)
    .optional()
    .describe(
      "The branch to investigate and fix, which defaults to the repository's default branch",
    ),
  fileIssue: z
    .boolean()
    .default(true)
    .describe(
      "Whether to file a GitHub issue for a real bug, which the fix's pull request closes",
    ),
  openPullRequest: z
    .boolean()
    .default(true)
    .describe(
      "Whether to have the coder agent open a pull request fixing a real bug found with at least medium confidence",
    ),
  draft: z
    .boolean()
    .default(false)
    .describe("Whether the fix's pull request opens as a draft"),
  logs: logChoiceSchema.optional(),
  ...modelChoiceSchema().shape,
});

export type BugReportInput = z.output<typeof bugReportInputSchema>;

export const emailSchema = z.object({
  messageId: z.string().min(1),
  from: z.string(),
  to: z.string(),
  subject: z.string(),
  date: z.string(),
  bodyText: z.string(),
  labels: z.array(z.string()),
});

export type Email = z.infer<typeof emailSchema>;

export interface TextAttachment {
  name: string;
  text: string;
}

export interface BugReport {
  title: string;
  sourceKey: string;
  evidence: string;
}
