import type { MarkdownPromptRenderer } from "@4arch/strompt";
import type { LanguageModel } from "ai";
import { z } from "zod";
import type { AnimatedScene, AnimationContext } from "../animation/types.js";
import { STYLE_IDS } from "./constants.js";

export type StyleId = (typeof STYLE_IDS)[number];

export type StyleChoice = StyleId | "auto";

export type StyleTexture = "none" | "paper" | "chalk" | "grid";

export interface StylePalette {
  background: string;
  text: string;
  primary: string;
  secondary: string;
  accent: string;
  highlight: string;
  muted: string;
}

export interface StyleFailure {
  failure: string;
  fix: string;
}

export interface StylePack {
  id: StyleId;
  name: string;
  summary: string;
  suitedFor: string;
  palette: StylePalette;
  font: string | null;
  strokeWidth: number;
  texture: StyleTexture;
  grain: boolean;
  timing: { enterSeconds: [number, number]; exitSeconds: [number, number] };
  mustHave: string[];
  forbidden: string[];
  knownFailures: StyleFailure[];
  helpers: string[];
  example: string;
  allowBluePurple: boolean;
}

export interface SandboxStyle {
  id: StyleId;
  palette: StylePalette;
  font: string | null;
  strokeWidth: number;
  texture: StyleTexture;
}

export const candidatesSchema = z.object({
  candidates: z
    .array(
      z.object({
        styleId: z.enum(STYLE_IDS),
        reason: z
          .string()
          .describe("Why this style suits the video, in one sentence"),
      }),
    )
    .describe("The best-suited styles, best first"),
});

export type Candidates = z.infer<typeof candidatesSchema>;

export const stillScoresSchema = z.object({
  scores: z.array(
    z.object({
      styleId: z.enum(STYLE_IDS),
      score: z
        .number()
        .int()
        .min(1)
        .max(10)
        .describe(
          "10 for a frame that nails the style and reads perfectly, 1 for a broken one",
        ),
      reason: z
        .string()
        .describe("What makes the frame better or worse, in one sentence"),
    }),
  ),
});

export type StillScores = z.infer<typeof stillScoresSchema>;

export interface StyleScore {
  styleId: StyleId;
  score: number;
  reason: string;
}

export interface StyleStill {
  styleId: StyleId;
  still: Uint8Array;
  code: string;
}

export type StyleSource = "requested" | "bake-off" | "fallback" | "chosen";

export interface StyleSelection {
  pack: StylePack;
  source: StyleSource;
  candidates: StyleScore[];
  starterCode: string | undefined;
  stills: StyleStill[];
}

export interface StyleContext {
  animation: Omit<AnimationContext, "style">;
  chooser: LanguageModel;
  reviewer: LanguageModel;
}

export interface StyleTake {
  pack: StylePack;
  take: AnimatedScene;
}

export interface StyleReport {
  styleId: StyleId;
  source: StyleSource;
  candidates: StyleScore[];
}

export type PromptSection = Parameters<
  NonNullable<Parameters<MarkdownPromptRenderer["section"]>[1]>
>[0];
