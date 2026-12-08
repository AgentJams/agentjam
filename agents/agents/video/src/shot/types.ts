import { type Clock, type Skill } from "@agentjam/lib-harness";
import type { IncomingTask } from "@agentjam/sdk";
import { z } from "zod";
import type { Ledger } from "../brief/types.js";
import type { VideoModels } from "../explainer/types.js";
import type { Workspace } from "../sandbox/types.js";
import { SHOT_ID, SHOT_LAYERS } from "./constants.js";

/** A shot as `vid new` records it in `project/shots/<id>/shot.json`. */
export const shotSchema = z.object({
  id: z.string().regex(SHOT_ID),
  start: z.number(),
  end: z.number(),
  duration: z.number(),
  width: z.number(),
  height: z.number(),
  fps: z.number(),
  layer: z.enum(SHOT_LAYERS),
  matte: z.boolean(),
});

export type Shot = z.infer<typeof shotSchema>;

export const shotOrderSchema = z.object({
  id: z.string().regex(SHOT_ID).describe("The shot's id, as given to vid new"),
  brief: z
    .string()
    .describe(
      "What the shot must show and how it should move, written for a designer who has seen nothing else: the " +
        "idea, the words on screen, where things sit relative to the speaker, what arrives when, and how it " +
        "connects to the shots around it. For a shot built before, what to change",
    ),
  directions: z
    .array(z.string())
    .describe("The ids of the ledger's directions this shot is meant to meet"),
  references: z
    .array(z.string())
    .default([])
    .describe(
      "The paths in reference/ of the files this shot recreates, such as a component's code or a recording of " +
        "it, which its builder reads before building. Empty when it recreates none",
    ),
});

export type ShotOrder = z.infer<typeof shotOrderSchema>;

export const submitShotInputSchema = z.object({
  notes: z
    .string()
    .describe(
      "What the shot shows and when, in a sentence or two, and anything the director should know about it",
    ),
});

export interface ShotMaterial {
  shot: Shot;
  page: string;
  words: string;
  tokens: string;
}

export interface CommandReport {
  ok: boolean;
  output: string;
}

export interface Submission {
  accepted: boolean;
  rendered: boolean;
  problems: string[];
  message: string;
}

export const shotOutcomeSchema = z.object({
  id: z.string(),
  rendered: z.boolean(),
  submitted: z.boolean(),
  notes: z.string(),
  problems: z.array(z.string()),
  steps: z.number(),
  seconds: z.number(),
});

export type ShotOutcome = z.infer<typeof shotOutcomeSchema>;

export interface ShotContext {
  models: VideoModels;
  task: IncomingTask;
  workspace: Workspace;
  clock: Clock;
  skills: Skill[];
  read: string[];
  ledger: Ledger;
}
