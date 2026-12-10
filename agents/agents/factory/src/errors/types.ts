import type { MarkdownPromptRenderer } from "@4arch/strompt";
import { modelChoiceSchema } from "@agentjam/lib-models";
import { z } from "zod";
import { REPOSITORY_PATTERN } from "../github/constants.js";
import type { IncidentSource } from "../incidents/types.js";
import type { Evidence } from "../investigation/types.js";
import { logChoiceSchema } from "../logs/types.js";

export const errorFixInputSchema = z.object({
  repository: z
    .string()
    .regex(REPOSITORY_PATTERN)
    .describe(
      "The GitHub repository whose code raises the errors, as owner/name",
    ),
  baseBranch: z
    .string()
    .min(1)
    .optional()
    .describe(
      "The branch to investigate and open pull requests against, which defaults to the repository's default branch",
    ),
  openPullRequest: z
    .boolean()
    .default(true)
    .describe("Whether to open a pull request fixing each error"),
  draft: z
    .boolean()
    .default(false)
    .describe("Whether pull requests open as drafts"),
  logs: logChoiceSchema.optional(),
  ...modelChoiceSchema().shape,
});

export type ErrorFixInput = z.output<typeof errorFixInputSchema>;

/** A section of a Strompt prompt, as the renderer hands it to the function that fills it. */
export type PromptSection = Parameters<
  NonNullable<Parameters<MarkdownPromptRenderer["section"]>[1]>
>[0];

export interface ReportedError {
  source: Extract<IncidentSource, "error" | "alert" | "deploy">;
  key: string;
  /** Identifies the alert rule and labels that fired, which each time they fire again shares. */
  alertKey?: string | undefined;
  url?: string | undefined;
  title: string;
  details: string[];
  stackTrace?: string | undefined;
  /** How the pull request resolves it: by fixing the cause, or by reverting the release that brought it. */
  remedy?: "fix" | "revert" | undefined;
}

/** Decides whether a new incident is investigated now, answering why not when it's held back. */
export type InvestigationGate = () => Promise<string | undefined>;

/** An error with what an investigation of production's evidence found about it, when there was one. */
export type ObservedError = ReportedError & {
  evidence?: Evidence | undefined;
};
