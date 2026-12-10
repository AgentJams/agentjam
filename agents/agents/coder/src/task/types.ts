import type { LedgerRow } from "@agentjam/lib-harness";
import type { Attachment, RecappedArtifact, TaskRecap } from "@agentjam/sdk";
import { z } from "zod";
import type { PiJob } from "../pi/types.js";

/** An attachment and the name it takes in the task directory, which is one safe path segment. */
export interface NamedAttachment {
  name: string;
  attachment: Attachment;
}

/** An artifact an earlier task delivered and the name it takes in the task directory's `previous/`. */
export interface NamedArtifact {
  name: string;
  artifact: RecappedArtifact;
}

/**
 * The ended task a follow-up follows up on, as the relay recapped it, with the names its delivered
 * artifacts and its attachments take under `previous/`.
 */
export interface EarlierTask {
  recap: TaskRecap;
  artifacts: NamedArtifact[];
  attachments: NamedAttachment[];
}

/**
 * What a requester sent with a task: its text, its attachments, the rows its work is held to, and
 * the earlier task it follows up on.
 */
export interface TaskBrief {
  request: string;
  attachments: NamedAttachment[];
  hasEvidence: boolean;
  ledger: LedgerRow[] | undefined;
  previous: EarlierTask | undefined;
}

/** Which of a task's attachments its skill takes: all of them, or none. */
export type AttachmentChoice = "all" | "none";

export interface BriefOptions {
  attachments: AttachmentChoice;
}

/** What `task.json` tells the tools in the sandbox about the checkout they run in. */
export interface TaskInfo {
  job: PiJob;
  repository: string;
  branch: string;
  baseBranch: string;
  baseSha: string;
}

/** What `dev check` writes to `checks.json`, as far as the report reads it. */
export const checksFileSchema = z.object({
  unchecked: z.array(z.string()).default([]),
  results: z
    .array(
      z.object({
        project: z.string(),
        kind: z.string(),
        command: z.string(),
        exitCode: z.number(),
        timedOut: z.boolean().default(false),
      }),
    )
    .default([]),
});

export type ChecksFile = z.infer<typeof checksFileSchema>;

/** What `dev prove` writes to `prove.json`, as far as the report reads it. */
export const proveFileSchema = z.object({
  command: z.string(),
  withFix: z.object({ exitCode: z.number() }),
  withoutFix: z
    .object({ exitCode: z.number(), timedOut: z.boolean().default(false) })
    .nullable(),
  proved: z.boolean(),
});

export type ProveFile = z.infer<typeof proveFileSchema>;

/** What `dev scan` writes to `scan.json`, as far as the report reads it. */
export const scanFileSchema = z.object({
  tools: z.record(z.string(), z.string()).default({}),
  findings: z
    .array(
      z.object({
        tool: z.string(),
        rule: z.string(),
        file: z.string(),
        line: z.number(),
        message: z.string(),
      }),
    )
    .default([]),
});

export type ScanFile = z.infer<typeof scanFileSchema>;

/** The records `dev` left of how a change was checked, each undefined when its command never ran. */
export interface Verification {
  checks: ChecksFile | undefined;
  prove: ProveFile | undefined;
  scan: ScanFile | undefined;
}

export interface Screenshot {
  name: string;
  bytes: Uint8Array<ArrayBuffer>;
}

export interface SkippedFile {
  name: string;
  reason: string;
}

/** The screenshots read out of a task's `shots/`, the ones left behind, and how many other files it held. */
export interface Screenshots {
  taken: Screenshot[];
  skipped: SkippedFile[];
  otherFiles: number;
}

export interface Recording {
  name: string;
  stream: AsyncIterable<Uint8Array>;
}

/** The recordings found in a task's `recordings/`, each read only as it's streamed, the ones left behind, and how many other files it held. */
export interface Recordings {
  taken: Recording[];
  skipped: SkippedFile[];
  otherFiles: number;
}

/** The screenshots and recordings delivered with a task, and the ones left behind. */
export interface Media {
  shots: Screenshots;
  recordings: Recordings;
}

export interface CiLogEntry {
  workflow: string;
  job: string;
  steps: string[];
  url: string;
  log: string;
}
