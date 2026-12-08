import type { TriggerContext } from "@agentjam/sdk";

/** How a task, or a trigger's `onScheduleActive`, reaches the connections the network holds for its schedule. */
export type ConnectionAccess = Pick<
  TriggerContext,
  "connectionFetch" | "connectionConfig"
>;
