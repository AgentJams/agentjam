import type {
  BilledTask,
  Clock,
  FinishGate,
  LedgerFinding,
  LedgerRow,
  Workspace,
} from "@agentjam/lib-harness";
import type { LanguageModel } from "ai";
import { z } from "zod";
import { COVERAGE_STATUSES } from "./constants.js";

/** What a blind reviewer is shown of one finding, as `template/sec/findings.py` gathers it. */
export const evidenceSchema = z.object({
  finding: z.object({
    id: z.string(),
    title: z.string(),
    category: z.string(),
    severity: z.string(),
    url: z.string(),
    summary: z.string(),
    steps: z.array(z.string()),
    evidence: z.string(),
  }),
  script: z.string(),
  exitCode: z.number(),
  output: z.string(),
  requestCount: z.number(),
  requests: z.array(
    z.object({
      method: z.string(),
      url: z.string(),
      decision: z.string(),
      reason: z.string().nullable(),
      status: z.number().nullable(),
    }),
  ),
});

export const coverageRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.enum(COVERAGE_STATUSES),
  note: z.string(),
});

/** What `sec gate` writes once it has run every finding's script again. */
export const gateReadingSchema = z.object({
  reruns: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      reproduced: z.boolean(),
      exitCode: z.number(),
    }),
  ),
  evidence: z.array(evidenceSchema),
  coverage: z.array(coverageRowSchema),
  problems: z.array(z.string()),
});

export type Evidence = z.infer<typeof evidenceSchema>;

export type CoverageRow = z.infer<typeof coverageRowSchema>;

export type GateReading = z.infer<typeof gateReadingSchema>;

/** What came of running `sec gate`: its reading, or why there is none. */
export type GateRead =
  | { reading: GateReading; failure?: undefined }
  | { reading?: undefined; failure: string };

/** A finding the blind reviewer judged, with what it said of it. */
export interface JudgedFinding extends LedgerFinding {
  title: string;
}

/** Everything a task's finish gate works with, kept across the attempts to finish. */
export interface GateRun {
  workspace: Workspace;
  reviewer: LanguageModel;
  signal: AbortSignal;
  clock: Clock;
  task: BilledTask;
  /** What must never reach the reviewer or the director, such as the test accounts' passwords. */
  secrets: string[];
  gate: FinishGate;
  /**
   * The reviewer's verdict on each piece of evidence it has judged, by the evidence's key.
   * INVARIANT: a verdict is never asked for twice on the same evidence, so calling finish again
   * can't turn a rejection into a pass.
   */
  verdicts: Map<string, LedgerFinding>;
  /** The coverage ledger as the last attempt read it, which is delivered beside the report. */
  ledger: LedgerRow[];
}
