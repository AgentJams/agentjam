import type { Clock, Workspace } from "@agentjam/lib-harness";
import type { IncomingTask } from "@agentjam/sdk";
import type { LanguageModel } from "ai";
import { z } from "zod";
import { MAX_KEPT_RUNS, MONITOR_STATE_VERSION } from "./constants.js";

export const reportDraftSchema = z.object({
  report: z
    .string()
    .describe(
      "The report in Markdown, covering exactly what the requester asked for, written only from the values given",
    ),
  changes: z
    .string()
    .describe(
      "What changed since the previous report, with the figures before and after, or empty when there is no previous report",
    ),
});

export const submitExtractorInputSchema = z.object({});

export const monitorReportSchema = z.object({
  checkedAt: z.iso.datetime(),
  urls: z.array(z.string()),
  report: z.string(),
  changed: z.boolean(),
  changes: z.string(),
  previousCheckedAt: z.iso.datetime().nullable(),
});

export const valuesSchema = z.record(z.string(), z.json());

export const monitorStateSchema = z.object({
  version: z.literal(MONITOR_STATE_VERSION),
  urls: z.array(z.string()),
  info: z.string(),
  report: monitorReportSchema,
  runs: z
    .array(z.object({ checkedAt: z.iso.datetime(), values: valuesSchema }))
    .min(1)
    .max(MAX_KEPT_RUNS),
});

export type ReportDraft = z.infer<typeof reportDraftSchema>;

export type MonitorReport = z.infer<typeof monitorReportSchema>;

/** What an extractor read from the pages: a value for each thing the report covers, by name. */
export type Values = z.infer<typeof valuesSchema>;

/** What a schedule's run leaves for the next one: its report and the values of its latest runs, newest first. */
export type MonitorState = z.infer<typeof monitorStateSchema>;

/** What a run goes on from: the extractor the previous run kept, and its state. */
export interface Previous extends MonitorState {
  script: string;
}

/** A value that differs between two runs. A name only one run has is undefined in the other. */
export interface ChangedValue {
  name: string;
  before: Values[string] | undefined;
  after: Values[string] | undefined;
}

/** What one check of the pages works with. */
export interface Check {
  task: IncomingTask;
  model: LanguageModel;
  clock: Clock;
  workspace: Workspace;
  urls: string[];
  info: string;
}

/** Whether a run of the extractor gave values, and what it printed. */
export interface Extraction {
  values: Values | undefined;
  output: string;
}
