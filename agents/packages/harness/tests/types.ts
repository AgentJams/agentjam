import type { Toolbox } from "../src/toolbox/services.js";
import type { CommandOutcome, Workspace } from "../src/workspace/types.js";

export type FakeHandler = (
  command: string,
) => Partial<CommandOutcome> | void | Promise<Partial<CommandOutcome> | void>;

export interface FakeSandbox {
  files: Map<string, string | Uint8Array>;
  commands: string[];
  workspace: Workspace;
  toolbox: Toolbox;
  on: (pattern: RegExp, handler: FakeHandler) => void;
}
