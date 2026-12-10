import type { IncomingTask } from "@agentjam/sdk";

/** How many files a task may deliver from its outputs directory, and how large they may be. */
export interface OutputLimits {
  files: number;
  fileBytes: number;
  totalBytes: number;
}

/** A filter each delivered file's text passes through, such as one that takes out a secret. */
export type OutputRedactor = (text: string) => string;

/** How a task delivers its outputs. With `redact`, it delivers only text files, each passed through it. */
export interface OutputOptions {
  limits?: OutputLimits;
  redact?: OutputRedactor;
}

/** A file in the outputs directory, named by its path inside it. */
export interface OutputFile {
  name: string;
  bytes: number;
}

/** A file that wasn't delivered, and why. */
export interface SkippedOutput {
  name: string;
  problem: string;
}

export interface Outputs {
  delivered: OutputFile[];
  skipped: SkippedOutput[];
}

/** Where `OutputServices.deliver` reads files from, so it works against any sandbox. */
export interface OutputSource {
  read(name: string): Promise<ReadableStream<Uint8Array>>;
}

export type OutputTask = Pick<IncomingTask, "deliver" | "update" | "signal">;
