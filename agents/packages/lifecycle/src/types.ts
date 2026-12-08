import type { Agent } from "@agentjam/sdk";

export type DrainableAgent = Pick<Agent, "drain" | "close">;

export interface ShutdownSteps {
  beforeClose?: () => unknown;
  afterClose?: () => unknown;
}
