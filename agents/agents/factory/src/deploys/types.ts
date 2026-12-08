import { modelChoiceSchema } from "@agentjam/lib-models";
import { z } from "zod";
import { REPOSITORY_PATTERN } from "../github/constants.js";
import type { GitHubDeployment, GitHubRelease } from "../github/types.js";
import type {
  Deploy,
  DeploySource,
  InvestigationAdapters,
} from "../investigation/types.js";
import { logChoiceSchema } from "../logs/types.js";
import {
  DEFAULT_MIN_ERRORS,
  DEFAULT_REGRESSION_FACTOR,
  DEFAULT_WINDOW_MINUTES,
  MAX_WINDOW_MINUTES,
  MIN_WINDOW_MINUTES,
} from "./constants.js";

const watchInputSchema = z.object({
  repository: z
    .string()
    .regex(REPOSITORY_PATTERN)
    .describe(
      "The GitHub repository whose releases are deployed, as owner/name",
    ),
  windowMinutes: z
    .number()
    .int()
    .min(MIN_WINDOW_MINUTES)
    .max(MAX_WINDOW_MINUTES)
    .default(DEFAULT_WINDOW_MINUTES)
    .describe(
      "How long before and after a deploy errors are counted. A deploy is judged once this long has passed",
    ),
  regressionFactor: z
    .number()
    .min(1)
    .default(DEFAULT_REGRESSION_FACTOR)
    .describe(
      "A deploy is a regression when the errors after it are at least this many times those before it",
    ),
  minErrors: z
    .number()
    .int()
    .min(1)
    .default(DEFAULT_MIN_ERRORS)
    .describe(
      "A deploy is a regression only when at least this many errors followed it",
    ),
  baseBranch: z
    .string()
    .min(1)
    .optional()
    .describe(
      "The branch to investigate and open the revert against, which defaults to the repository's default branch",
    ),
  openPullRequest: z
    .boolean()
    .default(true)
    .describe("Whether to open a pull request reverting a regression"),
  draft: z
    .boolean()
    .default(true)
    .describe("Whether the revert opens as a draft"),
  logs: logChoiceSchema.optional(),
  ...modelChoiceSchema().shape,
});

export const githubDeployWatchInputSchema = watchInputSchema.extend({
  environment: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Only GitHub deployments to this environment, such as production. Every environment when left out",
    ),
  errorQuery: z
    .string()
    .min(1)
    .optional()
    .describe(
      "A search in the chosen logs' own language that finds the errors to count. It defaults to " +
        "error for Splunk and PostHog, and status:error for Datadog",
    ),
});

export type GitHubDeployWatchInput = z.output<
  typeof githubDeployWatchInputSchema
>;

export const sentryDeployWatchInputSchema = watchInputSchema.extend({
  region: z
    .enum(["us", "de"])
    .default("us")
    .describe("The Sentry region the organization's data lives in"),
  organization: z.string().min(1).describe("The Sentry organization's slug"),
  project: z
    .string()
    .min(1)
    .describe("The slug of the Sentry project whose releases to watch"),
});

export type SentryDeployWatchInput = z.output<
  typeof sentryDeployWatchInputSchema
>;

export const datadogDeployWatchInputSchema = watchInputSchema.extend({
  deployQuery: z
    .string()
    .min(1)
    .optional()
    .describe(
      "A Datadog event search that finds your deploy events, such as source:github deploy service:checkout. " +
        "It defaults to events that say deploy",
    ),
  errorMetric: z
    .string()
    .min(1)
    .describe(
      "A Datadog metric query whose points count errors, such as " +
        "sum:trace.http.request.errors{service:checkout}.as_count()",
    ),
});

export type DatadogDeployWatchInput = z.output<
  typeof datadogDeployWatchInputSchema
>;

export type DeployWatchInput = z.output<typeof watchInputSchema>;

/** What a repository records of its deploys on GitHub: its deployments, or its published releases when it has none. */
export interface GitHubDeployRecords {
  deployments: GitHubDeployment[];
  releases: GitHubRelease[];
}

/** How many errors a time range held, and whether every one of them was counted. */
export interface ErrorCount {
  count: number;
  complete: boolean;
}

export type ErrorCounter = (range: {
  from: Date;
  to: Date;
}) => Promise<ErrorCount>;

/** What one watch reads: where its deploys come from, how its errors are counted, and what an investigation may pull. */
export interface DeployWatch {
  /** Names the deploy source in the report and in the watch's stored position, such as "github". */
  name: string;
  /** What the deploys are, for the report, such as "GitHub deployments and releases". */
  deploysFrom: string;
  deploys: DeploySource;
  /** Counts errors, or says why this watch has no way to. */
  countErrors: ErrorCounter | string;
  /** What the errors are counted from, for the report. */
  errorsFrom: string;
  evidence: Omit<InvestigationAdapters, "logs">;
}

export type DeployVerdict = "regression" | "steady" | "unjudged";

export interface JudgedDeploy {
  deploy: Deploy;
  verdict: DeployVerdict;
  before: ErrorCount | undefined;
  after: ErrorCount | undefined;
  note: string;
  /** Whether the deploy is left for the next run to judge, since its errors couldn't be counted this time. */
  retry?: boolean | undefined;
}
