import { skillsWith } from "@agentjam/sdk";
import type { VideoModelsFactory } from "../model/types.js";

/** What every skill's `consider` and `perform` receive besides the agent. */
export interface AgentContext {
  /** Builds the models that write scripts and plans, write the Manim code, and review videos, from the model a task chose. */
  modelsFor: VideoModelsFactory;
}

export const defineSkill = skillsWith<AgentContext>();
