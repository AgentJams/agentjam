export interface RenderProfile {
  width: number;
  height: number;
  fps: number;
  timeoutMs: number;
}

export interface SandboxFile {
  path: string;
  data: string | Uint8Array | ReadableStream<Uint8Array>;
}

export interface CommandOutcome {
  exitCode: number;
  output: string;
}

export interface BeatTiming {
  beatId: string;
  startSeconds: number;
  endSeconds: number;
}

export interface LayoutItem {
  text: string;
  box: [left: number, bottom: number, right: number, top: number];
  fontSize: number | null;
}

export interface LayoutSample {
  seconds: number;
  items: LayoutItem[];
}

export interface LayoutAudit {
  frameWidth: number;
  frameHeight: number;
  samples: LayoutSample[];
}

export type RenderOutcome =
  | { ok: true; videoPath: string; timeline: BeatTiming[]; audit: LayoutAudit }
  | { ok: false; error: string };

export type RenderedScene = Extract<RenderOutcome, { ok: true }>;

export type TimeRange = [startSeconds: number, endSeconds: number];

export interface TextContrast {
  text: string;
  seconds: number;
  contrast: number;
}

export interface SceneMetrics {
  durationSeconds: number;
  blankRuns: TimeRange[];
  longestStillSeconds: number;
  stillShare: number;
  jumpSeconds: number[];
  contrast: TextContrast[];
}

export interface FilmMetrics {
  durationSeconds: number;
  fastRatio: number;
  longestStillSeconds: number;
  blankRuns: TimeRange[];
  bluePurpleShare: number;
  loudness: { integratedLufs: number | null; truePeakDb: number | null };
}

export interface HeardWord {
  word: string;
  start: number;
  end: number;
}

export type HeardNarration = Record<string, HeardWord[]>;

export interface SheetFrame {
  seconds: number;
  label: string;
}

export interface FileLabel {
  name: string;
  mimeType: string;
}

export type { Workspace } from "@agentjam/lib-harness";
