import { z } from "zod";
import { BULK_GROUPINGS } from "../bulk/constants.js";
import { OUTLOOK_SEARCH_FOLDERS } from "../mail/constants.js";
import type { MailChangeAction } from "../mail/types.js";

export type ThreadToolName =
  | "searchEmails"
  | "readThread"
  | "listLabels"
  | "trashThreads"
  | "addLabels"
  | "removeLabels"
  | "archiveThreads"
  | "markThreadsRead";

export type BulkToolName =
  | "countEmails"
  | "listEmails"
  | "previewBulkChange"
  | "applyBulkChange"
  | "undoBulkChange"
  | "listBulkChanges";

export type ComposeToolName = "saveDraft" | "sendEmail" | "sendDraft";

export type MailToolName = ThreadToolName | BulkToolName | ComposeToolName;

export type AutoDraftToolName =
  | "listAutoDraftRules"
  | "addAutoDraftRule"
  | "updateAutoDraftRule"
  | "removeAutoDraftRule"
  | "disableAutoDrafts";

export type ReportToolName =
  "findUnanswered" | "listSubscriptions" | "extractInvoices" | "extractEvents";

export type GuideToolName = "readSkill";

export type AssistantToolName =
  MailToolName | AutoDraftToolName | ReportToolName | GuideToolName;

/** The update a tool call shows while it runs, and the one it settles to once it returns. */
export interface ToolProgress {
  working: string;
  done: string;
}

/** What a skill has the assistant do in the requester's mailbox. */
export interface AssistantBrief {
  /** The skill's description, as the profile shows it. */
  description: string;
  /** The tools the model may call. */
  toolNames: AssistantToolName[];
  /** What the model adheres to, ahead of the guidelines every skill shares. */
  guidelines: string[];
  /**
   * The changes the skill's bulk plans may make, which are none unless it names them. They are the changes
   * its thread tools make, so a bulk plan gets no power a single tool call lacks.
   */
  bulkActions?: MailChangeAction[];
  /**
   * Whether the skill works from what day it is, so its prompt carries the time. The prompts of the skills
   * that don't are the same from one task to the next.
   */
  dated?: boolean;
}

export const threadIdsSchema = z.array(z.string()).min(1);

export const labelsSchema = z.array(z.string()).min(1);

export const ruleTextSchema = z.string().min(1);

export const bulkSearchSchema = z.object({
  query: z.string().trim().min(1),
  folder: z.enum(OUTLOOK_SEARCH_FOLDERS).optional(),
});

export const bulkGroupingSchema = z.enum(BULK_GROUPINGS);

export const planIdSchema = z.string().min(1);
