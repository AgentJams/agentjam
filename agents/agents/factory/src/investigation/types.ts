import type {
  BilledTask,
  Clock,
  FinishGate,
  Skill,
  StepCount,
  Uploads,
  Workspace,
} from "@agentjam/lib-harness";
import type { RemoteFile } from "@agentjam/sdk";
import type { LanguageModel } from "ai";
import { z } from "zod";
import type { LogAdapter, LogProvider } from "../logs/types.js";
import type {
  Alert,
  TelemetryAdapter,
  TelemetryProvider,
} from "../telemetry/types.js";
import {
  HYPOTHESIS_STATUSES,
  MAX_FILE_NAME_CHARS,
  MAX_HYPOTHESES,
} from "./constants.js";

/** One occurrence of the error under investigation, as its tracker recorded it. */
export interface ErrorEvent {
  id: string;
  timestamp: Date;
  title: string;
  message?: string | undefined;
  release?: string | undefined;
  environment?: string | undefined;
  platform?: string | undefined;
  culprit?: string | undefined;
  tags: Record<string, string>;
}

export interface ErrorEventPull {
  events: ErrorEvent[];
  /** Whether the events are every one the tracker holds, rather than only its newest. */
  complete: boolean;
}

/** Reads the occurrences of the error under investigation, paging through them all. */
export interface ErrorEventSource {
  listEvents(signal: AbortSignal): Promise<ErrorEventPull>;
}

/** A release reaching an environment. */
export interface Deploy {
  version: string;
  deployedAt: Date;
  environment?: string | undefined;
  url?: string | undefined;
  source: DeployProvider;
}

export type DeployProvider = "sentry" | "datadog" | "github";

export interface DeploySource {
  /**
   * Lists the deploys since a time.
   *
   * @param since The earliest deploy to include.
   * @param query Narrows the deploys in the provider's own language, where the provider has one.
   * @return The deploys, in any order.
   */
  listDeploys(since: Date, query?: string): Promise<Deploy[]>;
}

/** The connected providers an investigation can read, keyed by provider. */
export interface InvestigationAdapters {
  logs?: Partial<Record<LogProvider, LogAdapter>>;
  telemetry?: Partial<Record<TelemetryProvider, TelemetryAdapter>>;
  errorEvents?: ErrorEventSource | undefined;
  deploys?: Partial<Record<DeployProvider, DeploySource>>;
}

export type InvestigationToolName =
  | "searchLogs"
  | "getAlert"
  | "listAlerts"
  | "queryMetric"
  | "listSentryEvents"
  | "listDeploys";

/** What the pull tools of one investigation share: the sandbox they write to, the clock, and what they pulled so far. */
export interface PullContext {
  workspace: Workspace;
  signal: AbortSignal;
  clock: Clock;
  steps: StepCount;
  /** The tool the model hands its work in with, which is all it may call once time is up. */
  closingTool: string;
  // INVARIANT: alerts.json and deploys.json each hold every alert and deploy pulled so far, so a
  // second pull adds to the file instead of replacing what the first one found.
  alerts: Map<string, Alert>;
  deploys: Map<string, Deploy>;
}

/** What a pull tool tells the model of the file it wrote, in place of the rows themselves. */
export interface PullReport {
  file: string;
  rows: number;
  schema: string;
  samples: unknown[];
  /** What the model should know of the pull, such as that it stopped before the whole result set. */
  note?: string | undefined;
}

export const timeRangeSchema = z.object({
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
});

export type TimeRangeInput = z.infer<typeof timeRangeSchema>;

export const fileNameSchema = z
  .string()
  .min(1)
  .max(MAX_FILE_NAME_CHARS)
  .describe(
    "What to call the file, without its extension, such as checkout-errors",
  );

export type HypothesisStatus = (typeof HYPOTHESIS_STATUSES)[number];

/** One explanation of the problem, and the query over the evidence that supports or refutes it. */
export const hypothesisSchema = z.object({
  id: z.string().min(1),
  statement: z.string().min(1),
  status: z.enum(HYPOTHESIS_STATUSES),
  query: z.string().min(1).nullable(),
  result: z.string().nullable().optional(),
});

export type Hypothesis = z.infer<typeof hypothesisSchema>;

export const hypothesisLedgerSchema = z.object({
  hypotheses: z.array(hypothesisSchema).min(1).max(MAX_HYPOTHESES),
});

export type HypothesisLedger = z.infer<typeof hypothesisLedgerSchema>;

export const finishInputSchema = z.object({
  summary: z
    .string()
    .min(1)
    .describe(
      "What production showed, as markdown for the engineer who looks for the cause in the code: the " +
        "most telling evidence first, with the timestamps, lines and numbers quoted",
    ),
  rootCause: z
    .string()
    .nullable()
    .describe(
      "The id of the supported hypothesis that is the root cause, or null when the evidence shows none",
    ),
});

export type FinishInput = z.infer<typeof finishInputSchema>;

/** A hypothesis as an investigation leaves it, with what its query printed when the finish gate ran it. */
export interface TestedHypothesis extends Hypothesis {
  output?: string | undefined;
  /** Why the blind review found the query's output not to support the hypothesis, when it did. */
  rejection?: string | undefined;
}

/** The hypothesis an investigation names as the root cause, which a query over the evidence supports. */
export interface RootCause {
  statement: string;
  query: string;
  output: string;
}

export interface FinishedInvestigation {
  summary: string;
  rootCause: RootCause | undefined;
  hypotheses: TestedHypothesis[];
  /** Whether the investigation was handed in with a check still failing, since it was out of time, steps or refusals. */
  forced: boolean;
  /** Whether the blind review of the supported hypotheses ran, so each one left supported passed it. */
  reviewed: boolean;
}

/** What an investigation of production's evidence found, for the coder agent's investigation of the code. */
export interface Evidence extends FinishedInvestigation {
  /** `evidence.zip`, every file pulled and written, or undefined when it couldn't be packed or is too large to attach. */
  archive: Uint8Array | undefined;
}

/** Where an investigation stands while its model works: how often its finish was refused, and what was accepted. */
export interface InvestigationState extends FinishGate {
  finished: FinishedInvestigation | undefined;
}

/** What the finish gate of one investigation works with. */
export interface FinishContext {
  workspace: Workspace;
  signal: AbortSignal;
  clock: Clock;
  steps: StepCount;
  state: InvestigationState;
  /** The model that reviews the supported hypotheses blind. */
  reviewer: LanguageModel;
  task: BilledTask;
}

/** The blind reviewer's reason for each hypothesis it rejects, by id, or undefined when the review couldn't run. */
export type Rejections = Map<string, string> | undefined;

/** What an investigation works with besides its problem. */
export interface EvidenceOptions {
  /** The id of the incident under investigation, so a follow-up only takes over its own evidence. */
  incident: string;
  /** The skills the model may read while it works. */
  skills?: Skill[];
  /** The model that reviews the supported hypotheses blind, which can be a cheaper one. */
  reviewer?: LanguageModel;
  /** The requester's files, from the task and the earlier tasks it follows up on, copied beside the case. */
  files?: RemoteFile[];
}

/** What the investigation's director is told before it starts, besides the problem. */
export interface InvestigationOpening {
  uploads: Uploads;
  /** Whether the sandbox is an earlier task's, with the evidence it pulled. */
  filesKept: boolean;
}
