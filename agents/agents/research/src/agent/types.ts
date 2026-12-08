import type { ModelFactory } from "@agentjam/lib-models";
import { skillsWith } from "@agentjam/sdk";
import type { z } from "zod";
import type { monitorInputSchema } from "./skills/monitorWebpages.js";

/** What every skill's `consider` and `perform` receive besides the agent. */
export interface AgentContext {
  /** Builds the model the task's input chose, which does the skill's work. */
  modelFor: ModelFactory;
}

export const defineSkill = skillsWith<AgentContext>();

/** What a Monitor Webpages task asks for: the pages to check, and what to report on them. */
export type MonitorInput = z.infer<typeof monitorInputSchema>;
