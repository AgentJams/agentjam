import type { MemoryRelayOptions } from "@agentjam/sdk";
import type { LanguageModel } from "ai";
import type { Mock } from "vitest";
import type { CodingSandbox } from "../../agents/coder/src/sandbox/services.js";
import type {
  BootOptions,
  CodingRunOptions,
  CodingRunResult,
} from "../../agents/coder/src/sandbox/types.js";

/** What pi does in one of the coder agent's sandboxes. */
export interface PiWork {
  /** The JSON and text pi writes, keyed by path in the sandbox. */
  files: Record<string, unknown>;
  /** How pi's first runs end, in order. Every later run commits once and asks nothing. */
  runs?: Partial<CodingRunResult>[];
  /** The ids of the acceptance rows a reviewer in the sandbox finds unmet, which is none unless given. */
  unmet?: string[];
}

/** What pi does in the coder agent's sandboxes. */
export interface CoderSandboxScript {
  /** What pi does in a sandbox booted with the options given, asked once per sandbox. */
  work: (options: BootOptions) => PiWork;
}

/** A sandbox the coder agent booted, with what it was booted with and the files it holds. */
export interface BootedSandbox {
  options: BootOptions;
  files: Map<string, unknown>;
  code: Mock<(options: CodingRunOptions) => Promise<CodingRunResult>>;
  /** The snapshots taken of the sandbox, which later tasks on the repository boot from. */
  snapshots: string[];
  text: (path: string) => string | undefined;
}

export type JsonFileSchema = Parameters<CodingSandbox["readJsonFile"]>[1];

/** How the software factory's agents connect for a test: the relay's options, such as the secret connections the factory's tasks reach, and the factory's model. */
export interface FactoryNetworkOptions extends MemoryRelayOptions {
  factoryModel?: LanguageModel;
}
