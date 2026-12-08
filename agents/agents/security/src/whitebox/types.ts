import type { Clock, Uploads, Workspace } from "@agentjam/lib-harness";
import type { RestoredConversation } from "@agentjam/lib-traces";
import type { Attachment, IncomingTask } from "@agentjam/sdk";
import { z } from "zod";
import type { OwnedRepository } from "../github/types.js";

export const repositorySchema = z
  .string()
  .regex(/^[\w.-]+\/[\w.-]+$/)
  .describe(
    'The GitHub repository to review, as "owner/name". The GitHub account you connect must own or ' +
      "administer it",
  );

export const branchSchema = z
  .string()
  .regex(/^(?!.*\.\.)[\w.-]+(\/[\w.-]+)*$/)
  .optional()
  .describe(
    "The branch to review. Defaults to the repository's default branch",
  );

export const codeFindingSchema = z.looseObject({
  id: z.string(),
  title: z.string(),
  severity: z.string(),
  cwe: z.number().nullable(),
  file: z.string(),
  line: z.number(),
  why: z.string(),
  fix: z.string(),
  /** Whether the blind reviewer confirmed it, which only the host records, once the model is done. */
  confirmed: z.boolean().optional(),
});

export const codeFindingsSchema = z.array(codeFindingSchema);

export const finishInputSchema = z.object({});

export const scannedSecretsSchema = z.array(z.string());

export type CodeFinding = z.infer<typeof codeFindingSchema>;

/** A finding as the blind reviewer is shown it: beside the lines of code it cites, and nothing else. */
export interface CitedFinding {
  finding: CodeFinding;
  /** The cited lines, each numbered. Empty when the file can't be read. */
  code: string;
}

/** What the review's director starts from: the requester's instructions, the analysers' leads, and the earlier review's conversation it goes on from. */
export interface WhiteBoxReading {
  instructions: string | undefined;
  leads: string;
  restored: RestoredConversation | undefined;
  uploads: Uploads;
  /** Whether the sandbox is the earlier review's, with every file it wrote. */
  filesKept: boolean;
}

/** What a requester asked to have reviewed. */
export interface WhiteBoxRequest {
  repository: string;
  branch?: string | undefined;
  instructions?: string | undefined;
  /** The requester's files, from the task and the earlier tasks it follows up on, copied beside the project. */
  attachments?: Attachment[];
}

/** One review as its model loop runs: the sandbox it reads the repository in, and whether it handed in. */
export interface WhiteBoxRun {
  task: IncomingTask;
  workspace: Workspace;
  reviewed: OwnedRepository;
  /** The values of the secrets the scan found in the repository, which no tool result shows the model. */
  secrets: string[];
  clock: Clock;
  finished: boolean;
  refusals: number;
}

/** A finished review: its report, and the findings the blind reviewer confirmed. */
export interface WhiteBoxReview {
  reviewed: OwnedRepository;
  report: string;
  confirmed: CodeFinding[];
}
