import type { Attachment, IncomingTask } from "@agentjam/sdk";
import { z } from "zod";
import type { VideoModels } from "../explainer/types.js";
import { STYLE_IDS } from "../style/constants.js";
import { CANVAS_ASPECTS, MAX_EDIT_INPUT_SECONDS } from "./constants.js";

export type EditableFile =
  { kind: "project"; file: Attachment } | { kind: "video"; file: Attachment };

export type CanvasAspect = (typeof CANVAS_ASPECTS)[number];

export const canvasSchema = z.object({
  durationSeconds: z
    .number()
    .int()
    .min(1)
    .max(MAX_EDIT_INPUT_SECONDS)
    .describe("How long the video runs, in seconds"),
  aspect: z
    .enum(CANVAS_ASPECTS)
    .default("16:9")
    .describe(
      'The video\'s shape: "16:9" landscape, "9:16" portrait or "1:1" square',
    ),
});

export type Canvas = z.infer<typeof canvasSchema>;

/** What a studio edit is built over: an uploaded video, or a blank canvas every frame of which a shot builds. */
export type SourceFootage =
  { kind: "video"; video: Attachment } | { kind: "canvas"; canvas: Canvas };

export interface EditContext {
  models: VideoModels;
  task: IncomingTask;
}

/** What a studio edit works from: its footage, and what the requester attached with it. */
export interface EditSource {
  footage: SourceFootage;
  images: Attachment[];
  guidance: Attachment[];
  /** Code, markup and documents to build from, and on a canvas any videos, which go into the project as they are. */
  references: Attachment[];
  /** The project an earlier edit of the video delivered, which a follow-up changes instead of starting over. */
  project: Attachment | undefined;
  /** The earlier edit that delivered `project`, when it came from that task's recap. */
  follows: EarlierEdit | undefined;
}

export interface EarlierEdit {
  taskId: string;
  /** The video the earlier edit delivered, which its project assembles to, when the recap kept it. */
  video: Attachment | undefined;
}

export const projectChangesSchema = z.object({
  scriptNotes: z
    .string()
    .nullable()
    .describe(
      "Every change to what the narrator says or how the video is structured, or null when there's none",
    ),
  styleId: z
    .enum(STYLE_IDS)
    .nullable()
    .describe("The new art style, or null to keep the current one"),
  scenes: z
    .array(z.object({ sceneNumber: z.number().int(), notes: z.string() }))
    .describe(
      "Changes to how individual scenes look or move, without changing their narration",
    ),
  summary: z
    .string()
    .describe("A sentence or two on what will change, for the requester"),
});

export type ProjectChanges = z.infer<typeof projectChangesSchema>;
