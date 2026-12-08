import { z } from "zod";
import type { CheckpointRecord } from "../checkpoint/types.js";
import type { NarrationClip } from "../narration/types.js";
import type { FilmMetrics, HeardNarration } from "../sandbox/types.js";
import type { StyleReport } from "../style/types.js";

export const reviewSchema = z.object({
  findings: z.array(
    z.object({
      sceneNumber: z
        .number()
        .int()
        .describe("The number of the scene the issue is in"),
      severity: z
        .enum(["blocking", "minor"])
        .describe(
          "blocking when a viewer would notice it and be confused or put off, minor otherwise",
        ),
      issue: z
        .string()
        .describe(
          "What's wrong, where in the scene, and what would fix it, in one or two sentences",
        ),
    }),
  ),
});

export type Review = z.infer<typeof reviewSchema>;

export type FindingSeverity = Review["findings"][number]["severity"];

export type FindingSource = "review" | "film";

export interface SceneFinding {
  sceneNumber: number;
  severity: FindingSeverity;
  source: FindingSource;
  issue: string;
}

export interface NarrationQuality {
  beatId: string;
  wordErrorRate: number;
  resynthesized: boolean;
}

export interface NarrationCheck {
  clips: NarrationClip[];
  heard: HeardNarration;
  report: NarrationQuality[];
}

export interface SceneQuality {
  sceneNumber: number;
  previewNotes: string[];
}

export interface FilmQuality {
  metrics: FilmMetrics | null;
  issues: string[];
}

export interface FilmInspection {
  film: FilmQuality;
  findings: SceneFinding[];
}

export interface QualityReport {
  style: StyleReport;
  checkpoints: CheckpointRecord[];
  scriptIssues: string[];
  narration: NarrationQuality[];
  scenes: SceneQuality[];
  film: FilmQuality;
  findings: SceneFinding[];
  revisedScenes: number[];
}

export interface ReviewSheet {
  sceneNumber: number;
  sheet: Uint8Array;
}
