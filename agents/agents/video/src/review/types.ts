import { z } from "zod";
import type { LedgerFinding, LedgerRow, Span } from "../brief/types.js";
import type { SpokenWord } from "../guidance/types.js";
import { MAX_CRAFT_FINDINGS } from "./constants.js";

export const reviewSchema = z.object({
  rows: z
    .array(
      z.object({
        id: z.string().describe("The direction's id"),
        seen: z
          .string()
          .describe(
            "What its frames show at its moment, in a sentence: what is on screen, where it sits, and how much of it at once",
          ),
        pass: z
          .boolean()
          .describe(
            "Whether the video does what the requester asked, judged by what must be seen",
          ),
        note: z
          .string()
          .describe(
            "When it fails, what is missing or wrong and what would fix it. Empty when it passes",
          ),
      }),
    )
    .describe("One verdict for every direction given"),
  craft: z
    .array(
      z.object({
        where: z
          .string()
          .describe(
            "The second of the video it shows at, as on the frame's label, led by the clip's name when the frame is of a clip",
          ),
        issue: z.string().describe("What looks wrong, and what would fix it"),
        broken: z
          .boolean()
          .describe(
            "Whether a viewer would call it a mistake, rather than a matter of taste",
          ),
      }),
    )
    .max(MAX_CRAFT_FINDINGS)
    .describe(
      "What looks wrong apart from the directions, the worst first. Empty when nothing does",
    ),
});

export type ReviewDraft = z.infer<typeof reviewSchema>;

export type CraftFinding = ReviewDraft["craft"][number];

/** A shot as it went into the finished video, or into the one clip it is laid over. */
export interface ReviewedShot extends Span {
  id: string;
  layer: string;
  clip: string | null;
}

/** A clip delivered in place of the finished video, cut from a span of it, in seconds of the video. */
export interface ReviewedClip extends Span {
  name: string;
  width: number;
  height: number;
  durationSeconds: number;
  loudnessLufs: number | null;
  /** The name its captions are delivered under, or null when it has none. */
  captionsFile: string | null;
}

/** A sheet of frames across a span of the finished video, or of a clip, and the ledger rows judged from it. */
// INVARIANT: `span` is in seconds of the clip when `clip` names one, and of the video otherwise.
export interface Strip {
  name: string;
  clip: string | null;
  span: Span;
  frames: number;
  rows: string[];
}

export interface StripImage {
  strip: Strip;
  image: Uint8Array | undefined;
}

/** What code measured of the finished video, for the directions frames can't show. */
export interface ReviewedVideo {
  durationSeconds: number;
  sourceSeconds: number;
  keep: [start: number, end: number][];
  words: SpokenWord[];
  loudnessLufs: number | null;
  hasCaptionsFile: boolean;
  addedAudio: string[];
  maxDurationSeconds: number | undefined;
  tokens: string;
  /** The clips delivered in place of the video, which are all that is judged. Empty for one video. */
  clips: ReviewedClip[];
}

export interface ReviewRequest {
  rows: LedgerRow[];
  shots: ReviewedShot[];
  video: ReviewedVideo;
}

export interface Review {
  findings: LedgerFinding[];
  craft: CraftFinding[];
}
