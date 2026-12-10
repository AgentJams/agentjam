import type { Attachment } from "@agentjam/sdk";
import { z } from "zod";
import { CHECKPOINT_LEVELS } from "../checkpoint/constants.js";
import {
  MAX_EDIT_INPUT_SECONDS,
  MAX_EDIT_INSTRUCTIONS_CHARS,
} from "../editing/constants.js";
import {
  canvasSchema,
  type EarlierEdit,
  type EditSource,
} from "../editing/types.js";
import { modelChoiceSchema } from "../model/types.js";

export const editInputSchema = z.object({
  instructions: z
    .string()
    .trim()
    .min(1)
    .max(MAX_EDIT_INSTRUCTIONS_CHARS)
    .describe("What to change"),
  checkpoints: z
    .enum(CHECKPOINT_LEVELS)
    .default("none")
    .describe(
      'When the agent stops to ask you. "none" never asks. For a video, "key" shows you the storyboard before ' +
        'anything is built, and "all" also shows you a draft of the video. For a project file, "key" asks you ' +
        'to approve the planned changes, and "all" also asks about the storyboard',
    ),
  maxDurationSeconds: z
    .number()
    .int()
    .min(1)
    .max(MAX_EDIT_INPUT_SECONDS)
    .optional()
    .describe(
      "The longest an edited video may run, in seconds, for videos only. When the edit is delivered as clips, " +
        "each clip may run this long",
    ),
  canvas: canvasSchema
    .optional()
    .describe(
      "Makes the video from nothing instead of editing footage: a blank, silent canvas of this length and shape, " +
        "every frame of which is built. Videos attached with it are references, not footage. A follow-up keeps " +
        "the earlier canvas",
    ),
  ...modelChoiceSchema.shape,
});

export type EditInput = z.infer<typeof editInputSchema>;

/** A project an edit changes, and the files new to it, which are all an edit of it reads. */
export interface EarlierProject {
  project: Attachment;
  follows?: EarlierEdit;
  added: Attachment[];
}

export type EditRequest =
  | { kind: "project"; file: Attachment }
  | { kind: "studio"; source: EditSource };
