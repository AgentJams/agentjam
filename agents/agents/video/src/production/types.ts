import { z } from "zod";
import {
  MAX_DURATION_SECONDS,
  MAX_TOPIC_CHARS,
  MIN_DURATION_SECONDS,
} from "../agent/constants.js";
import type { AnimatedScene } from "../animation/types.js";
import type { CheckpointRecord } from "../checkpoint/types.js";
import { SPEECH_PROVIDERS } from "../narration/constants.js";
import type { NarrationClip } from "../narration/types.js";
import type { NarrationQuality } from "../quality/types.js";
import type { RenderedScene } from "../sandbox/types.js";
import {
  draftScriptSchema,
  type DraftedScript,
  type ExplainerBrief,
} from "../script/types.js";
import { MAX_STYLE_NOTES_CHARS, STYLE_IDS } from "../style/constants.js";
import type { StyleId, StyleSelection } from "../style/types.js";
import { MAX_PROJECT_CODE_CHARS, PROJECT_VERSION } from "./constants.js";

export type ProductionScene = Pick<
  AnimatedScene,
  "scene" | "code" | "notes"
> & {
  sheet: Uint8Array | undefined;
};

export interface Production {
  brief: ExplainerBrief;
  drafted: DraftedScript;
  // INVARIANT: keyed by `clipKey` of the narration a clip speaks, so a beat keeps its clip for as long as its text is unchanged.
  clips: Map<string, NarrationClip>;
  narration: NarrationQuality[];
  style: StyleSelection | undefined;
  scenes: Map<number, ProductionScene>;
  renders: Map<number, RenderedScene>;
  checkpoints: CheckpointRecord[];
}

export type StyledProduction = Production & { style: StyleSelection };

export interface ScriptDiff {
  changedBeats: string[];
  affectedScenes: number[];
}

export interface ScriptRevision<P extends Production> {
  production: P;
  diff: ScriptDiff;
}

export interface ProductionChanges {
  scriptNotes: string | null;
  styleId: StyleId | null;
  sceneNotes: Map<number, string[]>;
}

export const projectSchema = z.object({
  version: z.literal(PROJECT_VERSION),
  brief: z.object({
    topic: z.string().trim().min(1).max(MAX_TOPIC_CHARS),
    audience: z.string().trim().min(1).optional(),
    durationSeconds: z
      .number()
      .int()
      .min(MIN_DURATION_SECONDS)
      .max(MAX_DURATION_SECONDS),
    style: z.enum([...STYLE_IDS, "auto"]),
    styleNotes: z.string().trim().min(1).max(MAX_STYLE_NOTES_CHARS).optional(),
  }),
  script: draftScriptSchema,
  styleId: z.enum(STYLE_IDS),
  scenes: z.array(
    z.object({
      sceneNumber: z.number().int().min(1),
      code: z.string().max(MAX_PROJECT_CODE_CHARS),
      notes: z.array(z.string()),
    }),
  ),
  voice: z.object({ provider: z.enum(SPEECH_PROVIDERS), voiceId: z.string() }),
  clips: z.array(z.object({ narration: z.string(), wav: z.base64() })),
});

export type Project = z.infer<typeof projectSchema>;
