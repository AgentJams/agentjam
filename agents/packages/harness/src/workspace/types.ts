import type { IncomingTask } from "@agentjam/sdk";
import type { Sandbox } from "e2b";
import type { BilledTask } from "../clock/types.js";
import type { SandboxTemplate } from "../template/types.js";

export interface SandboxFile {
  path: string;
  data: string | Uint8Array | ReadableStream<Uint8Array>;
}

export interface CommandOutcome {
  exitCode: number;
  output: string;
}

export interface ListedFile {
  path: string;
  bytes: number;
}

export interface FileLabel {
  name: string;
  mimeType: string;
}

/** One task's sandbox, and how long it has run. */
export interface Workspace {
  sandbox: Sandbox;
  // INVARIANT: set while the sandbox runs, and undefined while it's paused.
  runningSince: number | undefined;
  billedSeconds: number;
  /** Whether `keep()` can pause the sandbox for a follow-up, because it was opened for a chain of them. */
  keepable?: boolean;
  /** Whether the sandbox booted from the snapshot `open` was given rather than from the template. */
  fromSnapshot?: boolean;
}

export interface OpenOptions {
  /** The first task of the task's chain of follow-ups, so a later task of the chain can adopt the sandbox once it's kept. */
  chain?: string | undefined;
  /** Metadata stamped on the sandbox, which a kept sandbox must carry for a follow-up to adopt it. */
  tags?: Record<string, string> | undefined;
  /** An E2B snapshot to boot from instead of the template, which falls back to the template when it can't boot. */
  snapshotId?: string | undefined;
}

export interface AdoptOptions {
  /** The tags the kept sandbox must carry, the same ones `open` stamped on it. */
  tags?: Record<string, string> | undefined;
  /** Checks a kept sandbox before it's claimed, so one this task can't use stays for another follow-up. */
  accepts?: ((sandbox: Sandbox) => Promise<boolean>) | undefined;
}

/** How `forTask` finds or opens a task's sandbox. */
export interface TaskSandboxOptions extends AdoptOptions {
  /** The earlier task whose kept sandbox to take over: the task's `previous` by default, or `false` to take over none. */
  adopts?: string | false;
  /** An E2B snapshot to boot a new sandbox from instead of the template. */
  snapshotId?: string;
}

/** The task a sandbox works for, which `forTask` finds it by and `release` bills it to. */
export type SandboxTask = BilledTask &
  Pick<
    IncomingTask,
    "id" | "chain" | "previous" | "resumed" | "scheduleId" | "handedOver"
  >;

/** How a task's sandbox came to it: the one an earlier attempt at it left, one an earlier task kept, or a new one. */
export type WorkspaceOrigin = "reopened" | "adopted" | "opened";

export interface TaskWorkspace {
  workspace: Workspace;
  origin: WorkspaceOrigin;
}

export interface ReleaseOptions {
  /** Runs before the sandbox is kept, such as to delete what a follow-up mustn't find. When it throws, the sandbox is closed instead. */
  beforeKeep?: (workspace: Workspace) => Promise<void>;
}

/** The directories of a sandbox a model works in. */
export interface WorkspaceLayout {
  /** The directory holding everything a model may read. */
  root: string;
  /** The directory commands run in, which `write` and `edit` are held to. */
  project: string;
  /** The directory the skills' files are copied to. */
  skills: string;
  /** The directory the requester's files are copied to, beside the project, which `view` reads and `write` and `edit` refuse. */
  uploads: string;
  /** The directory whose files `deliverOutputs` delivers as they are, outside anything the agent commits or packs, which `write` and `edit` reach. */
  outputs: string;
}

export interface WorkbenchSettings {
  template: SandboxTemplate;
  layout: WorkspaceLayout;
  /** The environment every command in the sandbox runs with. */
  envs: Record<string, string>;
  /** How long a sandbox may run, leaving out the time it is paused. */
  timeoutMs: number;
  /** The largest file `deliverFile` sends to a task. */
  maxDeliveryBytes: number;
  /** How long a sandbox kept for a follow-up stays paused before the sweep shuts it down. A workbench without it keeps none. */
  keptForMs?: number;
}
