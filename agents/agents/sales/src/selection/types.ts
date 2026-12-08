import type {
  Clock,
  FinishGate,
  Skill,
  StepCount,
  Workspace,
} from "@agentjam/lib-harness";
import type { SupportedModel } from "@agentjam/lib-models";
import type { Attachment } from "@agentjam/sdk";
import { z } from "zod";
import { PROSPECTS_FILE } from "../leads/constants.js";
import type { CustomerList, Lead } from "../leads/types.js";
import type { ProspectingContext } from "../prospecting/types.js";
import { DEFAULT_SEARCH_RESULTS, MAX_SEARCH_RESULTS } from "./constants.js";

export const searchInputSchema = z.object({
  query: z.string().describe("A semantic description of what to find"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_SEARCH_RESULTS)
    .optional()
    .describe(
      `How many results to return, ${DEFAULT_SEARCH_RESULTS} by default`,
    ),
});

export const researchInputSchema = z.object({
  request: z.string().describe("A complete description of what to research"),
});

export const submissionSchema = z.object({
  icp: z
    .string()
    .describe("A short description of the ideal customer profile you targeted"),
  file: z
    .string()
    .describe(
      `The JSONL file of your prospects in the project, which leads select writes to ${PROSPECTS_FILE}`,
    ),
});

export const submittedRowSchema = z.object({
  name: z.string().trim().min(1),
  linkedinUrl: z.string().trim().min(1),
  title: z.string().nullish(),
  company: z.string().nullish(),
  companyDomain: z.string().nullish(),
  score: z.number().nullish(),
  rationale: z.string().trim().min(1),
});

// INVARIANT: only the host writes these records, into the task's trace, so the people they list were
// all returned by a host-run search of the task or the earlier tasks it follows up on.
export const selectionRecordSchema = z.object({
  selection: z.object({
    leads: z
      .array(
        z.custom<Lead>(
          (value) =>
            typeof value === "object" &&
            value !== null &&
            "linkedinUrl" in value,
        ),
      )
      .default([]),
    searches: z.number().default(0),
    notes: z.number().default(0),
    sandboxSeconds: z.number().default(0),
  }),
});

export type SearchInput = z.infer<typeof searchInputSchema>;

export type SelectionRecord = z.input<
  typeof selectionRecordSchema
>["selection"];

export type EarlierSelection = z.output<
  typeof selectionRecordSchema
>["selection"];

export type Submission = z.infer<typeof submissionSchema>;

export interface SelectedProspect {
  name: string;
  linkedinUrl: string;
  title?: string | undefined;
  company?: string | undefined;
  companyDomain?: string | undefined;
  score?: number | undefined;
  rationale: string;
}

export interface ProspectSelection {
  icp: string;
  prospects: SelectedProspect[];
}

/** The rows of a submitted file that may be handed in, and what is wrong with the rest. */
export interface CheckedSubmission {
  prospects: SelectedProspect[];
  problems: string[];
}

export interface SelectionBrief {
  request: string;
  company?: string | undefined;
  companyUrl?: string | undefined;
  limit: number;
  customers: CustomerList | undefined;
  attachments: Attachment[];
  model: SupportedModel;
}

/** The sandbox a task's search works in, and whether it holds the files of the attempt or task the search picks up from. */
export interface SelectionWorkspace {
  workspace: Workspace;
  filesKept: boolean;
}

/** One task's search for prospects: its sandbox, its budget, and what its searches have found. */
export interface SelectionSession {
  context: ProspectingContext;
  brief: SelectionBrief;
  workspace: Workspace;
  clock: Clock;
  steps: StepCount;
  skills: Skill[];
  read: string[];
  // INVARIANT: holds every person a host-run search returned, by LinkedIn profile, and nobody else,
  // so a prospect is submitted only when a search really found them.
  found: Map<string, Lead>;
  searches: number;
  notes: number;
  researchRequests: number;
  gate: FinishGate;
  stepsAtTimeUp: number | undefined;
  abandoned: boolean;
  selection: ProspectSelection | undefined;
}
