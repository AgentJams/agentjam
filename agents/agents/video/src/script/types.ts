import { z } from "zod";
import type { StyleChoice } from "../style/types.js";

export const draftScriptSchema = z.object({
  title: z.string().describe("The video's title, shown on its opening frame"),
  scenes: z.array(
    z.object({
      title: z.string().describe("A short name for what the scene explains"),
      visualPlan: z
        .string()
        .describe(
          "The scene's look as a whole: its layout, color roles, and the objects that persist across its beats",
        ),
      beats: z.array(
        z.object({
          narration: z
            .string()
            .describe(
              "One to three sentences the narrator speaks, written exactly as they should be said",
            ),
          visuals: z
            .string()
            .describe(
              "What appears, moves, transforms or is highlighted on screen while the narration is spoken",
            ),
          onScreenText: z
            .array(z.string())
            .describe(
              "Every word, label or number written on screen during the beat, one entry per piece of " +
                "text, excluding pure math notation. Empty when the beat has no text",
            ),
        }),
      ),
    }),
  ),
});

export type DraftScript = z.infer<typeof draftScriptSchema>;

export interface ExplainerBrief {
  topic: string;
  audience?: string | undefined;
  durationSeconds: number;
  style: StyleChoice;
  styleNotes?: string | undefined;
}

export interface Beat {
  id: string;
  narration: string;
  visuals: string;
  onScreenText: string[];
}

export interface Scene {
  number: number;
  className: string;
  title: string;
  visualPlan: string;
  beats: Beat[];
}

export interface Script {
  title: string;
  scenes: Scene[];
}

export interface DraftedScript {
  script: Script;
  issues: string[];
}

export interface ScriptFeedback {
  script: Script;
  notes: string;
}
