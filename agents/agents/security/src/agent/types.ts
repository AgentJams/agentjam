import type { ModelFactory } from "@agentjam/lib-models";
import { skillsWith } from "@agentjam/sdk";
import type { LanguageModel } from "ai";

/** What every skill's `consider` and `perform` receive besides the agent. */
export interface AgentContext {
  /**
   * Builds the model the task's input chose, which every role of the task runs on: it directs the
   * test or the review in its sandbox, judges each finding blind before it is delivered, and reads
   * the report before a fix is asked for.
   */
  modelFor: ModelFactory;
  /** The model that judges whether a proposed test needs a login, `LOGIN_CHECK_MODEL` whatever the task's model. */
  loginCheckModel: LanguageModel;
}

export const defineSkill = skillsWith<AgentContext>();
