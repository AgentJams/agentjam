import type { IncomingTask } from "@agentjam/sdk";
import type { LanguageModel } from "ai";
import { z } from "zod";
import type { RenderedScene, Workspace } from "../sandbox/types.js";
import type { Scene, Script } from "../script/types.js";
import type { StylePack } from "../style/types.js";

export const renderSceneInputSchema = z.object({
  code: z
    .string()
    .describe(
      "The complete Python source of the scene file, starting with its imports",
    ),
});

export interface AnimationContext {
  model: LanguageModel;
  task: Pick<IncomingTask, "step" | "signal" | "incrementCost">;
  workspace: Workspace;
  script: Script;
  clipDurations: Map<string, number>;
  style: StylePack;
}

export interface SceneRevision {
  code: string;
  notes: string[];
}

export interface AnimateOptions {
  revision?: SceneRevision | undefined;
  starterCode?: string | undefined;
  maxSteps?: number | undefined;
}

export interface PreviewTake {
  preview: RenderedScene;
  sheet: Uint8Array;
}

export interface AnimatedScene extends PreviewTake {
  scene: Scene;
  code: string;
  notes: string[];
}

export interface PreviewResult {
  ok: boolean;
  message: string;
  notes: string[];
  sheet: string | undefined;
}

export interface Preview {
  result: PreviewResult;
  take: PreviewTake | undefined;
}

export interface LayoutOccurrence {
  samples: number;
  firstSeconds: number;
  lastSeconds: number;
  worstShare: number;
}
