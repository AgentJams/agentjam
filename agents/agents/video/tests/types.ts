import type { IncomingTask, LabeledContent } from "@agentjam/sdk";
import type {
  CommandOutcome,
  RenderProfile,
  Workspace,
} from "../src/sandbox/types.js";
import type { Scene } from "../src/script/types.js";
import type { SandboxStyle } from "../src/style/types.js";

export interface RenderCall {
  scene: Scene;
  code: string;
  profile: RenderProfile;
  style: SandboxStyle;
}

export type FakeHandler = (
  command: string,
) => Partial<CommandOutcome> | void | Promise<Partial<CommandOutcome> | void>;

export interface FakeStudio {
  files: Map<string, string | Uint8Array>;
  commands: string[];
  workspace: Workspace;
  on: (pattern: RegExp, handler: FakeHandler) => void;
}

export interface FakeTask {
  task: IncomingTask;
  updates: string[];
  delivered: LabeledContent[];
  questions: string[];
}

export interface FakeTaskOptions {
  resumed?: boolean;
  handedOver?: boolean;
  replies?: string[];
}

export interface FakeFile {
  text: string;
  name: string;
  mimeType: string;
}
