import type { ObjectOutput } from "@agentjam/lib-models";
import type { IncomingTask } from "@agentjam/sdk";
import type { LanguageModel } from "ai";
import type { CheckpointLevel } from "../checkpoint/types.js";
import type { Project } from "../production/types.js";
import type {
  FilmQuality,
  QualityReport,
  SceneFinding,
} from "../quality/types.js";

export interface VideoModels {
  script: LanguageModel;
  animation: LanguageModel;
  review: LanguageModel;
  objectOutput: ObjectOutput;
}

export interface ProductionContext {
  models: VideoModels;
  task: IncomingTask;
  checkpoints: CheckpointLevel;
}

export interface TimedBeat {
  startSeconds: number;
  endSeconds: number;
  narration: string;
  visuals: string;
}

export interface TimedScene {
  title: string;
  startSeconds: number;
  endSeconds: number;
  beats: TimedBeat[];
}

export interface TimedScript {
  title: string;
  durationSeconds: number;
  scenes: TimedScene[];
}

export interface Cut {
  videoPath: string;
  timedScript: TimedScript;
  film: FilmQuality;
  findings: SceneFinding[];
}

export interface Explainer {
  script: TimedScript;
  quality: QualityReport;
  project: Project;
}
