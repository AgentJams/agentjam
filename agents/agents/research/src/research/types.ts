import type {
  Clock,
  DirectorSession,
  FinishGate,
  LedgerRow,
  Skill,
  Uploads,
  Workspace,
} from "@agentjam/lib-harness";
import type { SupportedModel } from "@agentjam/lib-models";
import type { RestoredConversation } from "@agentjam/lib-traces";
import type { IncomingTask } from "@agentjam/sdk";
import type { LanguageModel } from "ai";
import { z } from "zod";
import type { LastRun, PreviousBrief } from "../digests/types.js";
import type { Deliverable, ResearchKind } from "../kinds/types.js";
import { offerSchema } from "../offers/types.js";
import type { ResearcherOutcome } from "../researcher/types.js";
import type { ReviewRound } from "../review/types.js";
import { MAX_DELIVERED_FILES, MAX_LEDGER_ROWS } from "./constants.js";

export const planSchema = z.object({
  questions: z
    .array(
      z
        .string()
        .describe(
          "One sub-question in a sentence, specific enough that a reader can tell whether a report answers it",
        ),
    )
    .min(1)
    .max(MAX_LEDGER_ROWS)
    .describe(
      "The sub-questions that together answer the request, the most important first",
    ),
});

export const finishInputSchema = z.object({
  files: z
    .array(z.string())
    .max(MAX_DELIVERED_FILES)
    .describe(
      "Files of the project to deliver beside the report, such as out/report.pdf, when the requester asked for one. Empty otherwise",
    ),
  unmet: z
    .array(
      z.object({
        id: z.string().describe("The row's id"),
        reason: z
          .string()
          .describe("What was tried, and why no source settles it"),
      }),
    )
    .describe(
      "The ledger rows no source could answer, which the report says plainly. Empty when every row is answered",
    ),
  offer: offerSchema
    .nullable()
    .describe(
      "A schedule to offer the requester at the end of the report, when what it answers goes on changing and they " +
        "would want to hear of it. null when the answer stays answered, which is most reports",
    ),
});

export type FinishInput = z.infer<typeof finishInputSchema>;

export type Concession = FinishInput["unmet"][number];

/** What every model loop of one research task shares. */
export interface ResearchContext {
  task: IncomingTask;
  kind: ResearchKind;
  // INVARIANT: set only when the requester asked for a file beside the report, which the finish gate then requires.
  format: Deliverable | undefined;
  // INVARIANT: set only for a digest with an earlier run to report changes since.
  last: LastRun | undefined;
  uploads: Uploads;
  model: LanguageModel;
  // INVARIANT: the name of the model `model` was built from.
  chosenModel: SupportedModel;
  workspace: Workspace;
  // INVARIANT: set only when the workspace is the earlier task's kept sandbox, whose project is already in place.
  adopted: boolean;
  // INVARIANT: set only when the director goes on from the earlier task's conversation, which holds what it read on the web.
  restored: RestoredConversation | undefined;
  clock: Clock;
  skills: Skill[];
}

/** The sandbox a task researches in, and whether it's the earlier task's, kept for the follow-up. */
export interface ResearchWorkspace {
  workspace: Workspace;
  adopted: boolean;
}

/** What a task goes on from: an earlier task's whole project, only the report it delivered, the brief of a digest's last run, or nothing. */
export type Earlier = "project" | "report" | "brief" | undefined;

/** How a task's project starts: the request it works from, its ledger, and what a follow-up changed of an earlier one. */
export interface Opening {
  brief: string;
  ledger: LedgerRow[];
  earlier: Earlier;
  added: LedgerRow[];
  retired: LedgerRow[];
  // INVARIANT: set only when the task goes on from an earlier project, to what `res status` says of it.
  status: string | undefined;
  // INVARIANT: set only when the task is a digest that goes on from an earlier run's project, whose report it is.
  previous: PreviousBrief | undefined;
}

/** What a task asks for beyond its kind: the model it runs on, a file beside the report, and the run a digest goes on from. */
export interface ResearchOptions {
  model: SupportedModel;
  format?: Deliverable | undefined;
  last?: LastRun | undefined;
}

/** A file the director asked to deliver that isn't delivered, and why. */
export interface UndeliveredFile {
  file: string;
  problem: string;
}

/** What the latest finish found that the director didn't put right, which the delivered report says plainly. */
export interface Standing {
  citationProblems: string[];
  reviewError: string | undefined;
  undelivered: UndeliveredFile[];
}

/** What the director handed in, and whether it was delivered whatever the checks found. */
export interface Finished extends FinishInput {
  forced: boolean;
}

/** One research task as it runs, from its opening to what the director hands in. */
export interface Session extends Opening {
  context: ResearchContext;
  director: DirectorSession;
  gate: FinishGate;
  review: ReviewRound | undefined;
  standing: Standing;
  researchers: ResearcherOutcome[];
  finish: Finished | undefined;
  // INVARIANT: the director asks its requester at most one question in a task.
  asked: boolean;
  // INVARIANT: an offer that can't be made is sent back to the director once, and left out after that.
  offerReturned: boolean;
}

/** How a task's run went, kept in the project for whoever opens it later. */
export interface RunRecord extends Standing {
  taskId: string;
  earlier: Earlier;
  elapsedSeconds: number;
  modelCents: number;
  directorSteps: number;
  refusals: number;
  forced: boolean;
  researchers: Omit<ResearcherOutcome, "notes">[];
}
