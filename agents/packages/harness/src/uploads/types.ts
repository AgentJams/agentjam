import type { Agent, RemoteFile, TaskRecap } from "@agentjam/sdk";

/** How many files a task may copy into its sandbox, and how large they may be. */
export interface UploadLimits {
  files: number;
  fileBytes: number;
  totalBytes: number;
}

/** A file copied into the uploads directory, or found there already. */
export interface Upload {
  name: string;
  path: string;
  bytes: number;
}

/** A file that wasn't copied, and why. */
export interface SkippedUpload {
  name: string;
  problem: string;
}

export interface Uploads {
  taken: Upload[];
  skipped: SkippedUpload[];
}

/** Where `UploadServices.copy` writes files, so it works against any sandbox. */
export interface UploadTarget {
  write(path: string, data: ReadableStream<Uint8Array>): Promise<void>;
  size(path: string): Promise<number | undefined>;
  remove(path: string): Promise<void>;
}

export interface UploadOptions {
  /** The directory the files are copied into. */
  directory: string;
  limits?: UploadLimits | undefined;
  /** Stops the copying when the task is canceled. */
  signal: AbortSignal;
}

/** How `Workbench.upload` copies files, into the layout's uploads directory unless told another. */
export type WorkspaceUploadOptions = Omit<UploadOptions, "directory"> &
  Partial<Pick<UploadOptions, "directory">>;

/** The task or proposal whose chain of follow-ups `chainFiles` gathers files from. */
export interface ChainTask {
  attachments: RemoteFile[];
  previous?: TaskRecap | undefined;
}

export type TaskRecaller = Pick<Agent, "recallTask">;
