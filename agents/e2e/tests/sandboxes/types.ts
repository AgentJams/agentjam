import type { WorkspaceOrigin } from "@agentjam/lib-harness";
import type { Agent, IncomingTask } from "@agentjam/sdk";

/** What a probe task found in its sandbox. */
export interface Visit {
  taskId: string;
  chain: string;
  sandboxId: string;
  origin: WorkspaceOrigin;
  /** The task that worked in the sandbox before this one, by the file it left in the project. */
  left: string | undefined;
  /** The files copied in from the task's chain, by name or by their path in the project. */
  files: string[];
}

/** What a model's tools did with an uploaded file: read it, failed to overwrite and edit it, and read it again. */
export interface UploadAccess {
  viewed: string;
  written: string;
  edited: string;
  viewedAgain: string;
}

export type Visitor<Found extends Visit> = (
  task: IncomingTask,
  agent: Agent,
) => Promise<Found>;

/** An agent whose tasks each visit an agent's sandbox, the requester proposing them, and what each found. */
export interface Probe<Found extends Visit = Visit> {
  agent: Agent;
  requester: Agent;
  visits: Map<string, Found>;
  /** The chains whose sandboxes the probe closes when it's done. */
  chains: Set<string>;
}
