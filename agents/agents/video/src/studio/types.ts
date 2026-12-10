import {
  type Clock,
  type Skill,
  type SkippedUpload,
} from "@agentjam/lib-harness";
import type { ModelMessage } from "ai";
import { z } from "zod";
import {
  ledgerSchema,
  type Ledger,
  type LedgerRow,
  type Theme,
} from "../brief/types.js";
import type { EditContext } from "../editing/types.js";
import type { EditInput } from "../followUp/types.js";
import { reviewSchema } from "../review/types.js";
import type { Workspace } from "../sandbox/types.js";
import { SHOT_LAYERS } from "../shot/constants.js";
import {
  shotOrderSchema,
  shotOutcomeSchema,
  type ShotOutcome,
} from "../shot/types.js";
import {
  CLIP_NAME,
  MAX_ASK_FILES,
  MAX_QUESTION_CHARS,
  MAX_SPOKEN_LINE_CHARS,
  MAX_SPOKEN_LINES,
  MESSAGE_ROLES,
  VOICE_NAME,
} from "./constants.js";

const timedWordSchema = z.object({
  word: z.string(),
  start: z.number(),
  end: z.number(),
});

/** The footage an edit is built on, as `vid ingest` and `vid cut` record it in `edit/base.json`. */
export const baseSchema = z.object({
  duration: z.number().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  fps: z.number().positive(),
  hasAudio: z.boolean(),
  sourceDuration: z.number().positive(),
  canvas: z.boolean().default(false),
  keep: z.array(z.tuple([z.number(), z.number()])),
  words: z.array(timedWordSchema),
});

export type Base = z.infer<typeof baseSchema>;

const measuredSchema = z.object({
  durationSeconds: z.number(),
  longestStillSeconds: z.number(),
  blankRuns: z.array(z.tuple([z.number(), z.number()])),
  loudness: z.object({
    integratedLufs: z.number().nullable(),
    truePeakDb: z.number().nullable(),
  }),
});

/** What `vid gate` measured of the assembled video and its clips, from `project/out/gate.json`. */
export const gateSchema = measuredSchema.extend({
  clips: z.array(measuredSchema.extend({ name: z.string() })).default([]),
  problems: z.array(z.string()),
});

export type Gate = z.infer<typeof gateSchema>;

/** A clip `vid assemble` cut from the finished video, in seconds of the base, at the size it was cut. */
const clipSchema = z.object({
  name: z.string().regex(CLIP_NAME),
  start: z.number(),
  end: z.number(),
  aspect: z.string().nullable(),
  focus: z.union([z.literal("face"), z.number()]),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  tracked: z.boolean().describe("Whether its crop follows the speaker's face"),
});

export type Clip = z.infer<typeof clipSchema>;

/** What `vid assemble` made the finished video from, as it records in `project/out/assembly.json`. */
export const assemblySchema = z.object({
  shots: z.array(
    z.object({
      id: z.string(),
      start: z.number(),
      end: z.number(),
      layer: z.enum(SHOT_LAYERS),
      signature: z
        .string()
        .describe(
          "A hash of everything the shot renders from, which changes when the shot does",
        ),
      clip: z
        .string()
        .nullable()
        .default(null)
        .describe(
          "The clip it is laid over alone, or null for the whole video",
        ),
    }),
  ),
  audio: z.array(z.string()),
  footage: z
    .string()
    .describe("A hash of the cut, the sound laid over it and the clips"),
  clips: z
    .array(clipSchema)
    .default([])
    .describe("The clips delivered in place of the video, when it has any"),
});

export type Assembly = z.infer<typeof assemblySchema>;

export const buildShotsInputSchema = z.object({
  shots: z
    .array(shotOrderSchema)
    .min(1)
    .describe("Every shot to build now. They are built side by side"),
});

export const speakInputSchema = z.object({
  lines: z
    .array(
      z.object({
        name: z
          .string()
          .regex(VOICE_NAME)
          .describe(
            "A short name in lowercase letters, digits and dashes, which names the clip's file",
          ),
        text: z
          .string()
          .min(1)
          .max(MAX_SPOKEN_LINE_CHARS)
          .describe("What the voice says"),
      }),
    )
    .min(1)
    .max(MAX_SPOKEN_LINES),
});

export const finishInputSchema = z.object({
  summary: z
    .string()
    .describe("What the edit does, in a few sentences the requester will read"),
  unmet: z
    .array(
      z.object({
        id: z.string().describe("The direction's id in the ledger"),
        reason: z.string().describe("Why the edit doesn't meet it"),
      }),
    )
    .describe(
      "Every direction the edit does not meet, with why. Empty when it meets them all",
    ),
});

export type FinishInput = z.infer<typeof finishInputSchema>;

export const askInputSchema = z.object({
  question: z
    .string()
    .min(1)
    .max(MAX_QUESTION_CHARS)
    .describe(
      "The question, written to the requester, with what they need to know to answer it",
    ),
  files: z
    .array(z.string())
    .max(MAX_ASK_FILES)
    .describe(
      "Files of the project to send with the question, such as storyboard.md, a frame sheet or out/draft.mp4. " +
        "Empty when the question needs none",
    ),
});

export type AskInput = z.infer<typeof askInputSchema>;

/** One question the director put to the requester, with their reply and what it changed of the ledger. */
const askRecordSchema = z.object({
  question: z.string(),
  files: z.array(z.string()),
  reply: z.string().nullable(),
  added: z.array(z.string()),
  retired: z.array(z.string()),
});

export type AskRecord = z.infer<typeof askRecordSchema>;

const stageSecondsSchema = z.object({
  ingest: z.number(),
  brief: z.number(),
  direct: z.number(),
  build: z.number(),
  assemble: z.number(),
  review: z.number(),
  waiting: z.number(),
});

export type StageSeconds = z.infer<typeof stageSecondsSchema>;

export type Stage = keyof StageSeconds;

export interface Finish {
  summary: string;
  unmet: FinishInput["unmet"];
  gate: Gate | undefined;
  forced: boolean;
}

/** One blind review of the finished video: the rows it judged, the ones it failed, and what else it saw. */
const reviewRoundSchema = z.object({
  judged: z.array(z.string()),
  failed: z.array(z.string()),
  craft: reviewSchema.shape.craft,
  error: z.string().nullable(),
});

export type ReviewRound = z.infer<typeof reviewRoundSchema>;

/** A direction the requester withdrew in a follow-up or a reply, kept for the report. */
const retiredRowSchema = z.object({ id: z.string(), words: z.string() });

export type RetiredRow = z.infer<typeof retiredRowSchema>;

const isMessage = (value: unknown): value is ModelMessage =>
  typeof value === "object" &&
  value !== null &&
  "role" in value &&
  MESSAGE_ROLES.includes(String(value.role));

/**
 * How far an edit got, saved in its sandbox after every step of its director, so an attempt that
 * resumes the task after the agent restarts picks the edit up where it stopped.
 */
export const savedSessionSchema = z.object({
  ledger: ledgerSchema,
  followUp: z.boolean(),
  retired: z.array(retiredRowSchema),
  documents: z.array(z.string()),
  read: z.array(z.string()),
  outcomes: z.array(shotOutcomeSchema),
  stages: stageSecondsSchema,
  directorSteps: z.number().int().nonnegative(),
  nudges: z.number().int().nonnegative(),
  refusals: z.number().int().nonnegative(),
  reviewed: assemblySchema.nullable(),
  reviews: z.array(reviewRoundSchema),
  asks: z.array(askRecordSchema),
  elapsedMs: z.number().nonnegative(),
  spentCents: z.number().nonnegative(),
  sandboxSeconds: z.number().nonnegative(),
  messages: z.array(z.custom<ModelMessage>(isMessage)),
});

export type SavedSession = z.infer<typeof savedSessionSchema>;

/** Everything one edit's director and tools share while it runs. */
export interface Session {
  input: EditInput;
  context: EditContext;
  workspace: Workspace;
  clock: Clock;
  skills: Skill[];
  /** The names of the documents read into the ledger. */
  documents: string[];
  /** Whether the edit changes a project an earlier task delivered, rather than starting from footage alone. */
  followUp: boolean;
  retired: RetiredRow[];
  read: string[];
  ledger: Ledger;
  outcomes: ShotOutcome[];
  stages: StageSeconds;
  /** The director's conversation so far, which is saved after every step. */
  messages: ModelMessage[];
  directorSteps: number;
  nudges: number;
  refusals: number;
  /** The assembly the ledger's verdicts were last judged from, which shows what has changed since. */
  reviewed: Assembly | undefined;
  reviews: ReviewRound[];
  asks: AskRecord[];
  finish: Finish | undefined;
}

/** What an edit starts from: the footage, the ledger, and what an earlier edit left when it is a follow-up. */
export interface Opening {
  base: Base;
  ledger: Ledger;
  /** The images the requester attached, as paths in the project. */
  media: string[];
  /** The files the requester sent to build from, as paths in the project. */
  references: string[];
  /** The files sent to build from that couldn't be copied into the project, and why. */
  leftOut: SkippedUpload[];
  followUp: boolean;
  retired: RetiredRow[];
  reviewed: Assembly | undefined;
}

export interface OpenedWorkspace {
  workspace: Workspace;
  saved: SavedSession | undefined;
  /** Whether the workspace is the sandbox an earlier edit was kept in, which a follow-up took over. */
  adopted: boolean;
}

/** Whether the project went out with the edit, for a follow-up to change. */
export type ProjectDelivery =
  { delivered: true; bytes: number } | { delivered: false; reason: string };

export interface StudioReport {
  source: {
    durationSeconds: number;
    width: number;
    height: number;
    hasAudio: boolean;
    canvas: boolean;
  };
  base: { durationSeconds: number; keep: Base["keep"] };
  guidance: { documents: string[] };
  followUp: boolean;
  theme: Theme;
  summary: string;
  directions: { total: number; met: number };
  ledger: LedgerRow[];
  retired: RetiredRow[];
  unmet: FinishInput["unmet"];
  reviews: ReviewRound[];
  asks: AskRecord[];
  shots: ShotOutcome[];
  /** The clips delivered in place of the edited video, empty when the edit is one video. */
  clips: Clip[];
  gate: Gate | undefined;
  budget: {
    targetSeconds: number;
    ceilingSeconds: number;
    usedSeconds: number;
    reachedCeiling: boolean;
    directorSteps: number;
    modelCostCents: number;
  };
  stages: StageSeconds;
  skills: string[];
  project: ProjectDelivery;
}

export interface StudioEdit {
  storyboard: string;
  captions: string | undefined;
  quality: StudioReport;
}
