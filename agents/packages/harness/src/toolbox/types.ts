import type { Tool, ToolSet } from "ai";
import type { Sandbox } from "e2b";
import { z } from "zod";
import type { Clock, StepCount } from "../clock/types.js";
import type { Skill } from "../skill/types.js";
import type {
  CommandOutcome,
  SandboxFile,
  Workspace,
  WorkspaceLayout,
} from "../workspace/types.js";

/** How a toolbox reaches its sandbox, which `WorkspaceCommands` does for E2B. */
export interface ToolboxCommands {
  shell(
    sandbox: Sandbox,
    script: string,
    directory: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<CommandOutcome>;
  write(sandbox: Sandbox, files: SandboxFile[]): Promise<void>;
  readText(sandbox: Sandbox, path: string): Promise<string>;
  readBytes(sandbox: Sandbox, path: string): Promise<Uint8Array>;
  size(sandbox: Sandbox, path: string): Promise<number>;
}

/** What an agent's tools say of its own sandbox, which the model reads in their descriptions and results. */
export interface ToolboxWording {
  /** What `bash` says after how it runs: whether the sandbox is online, and which commands show images. */
  bash: string;
  /** What `view` shows. */
  view: string;
  /** Which commands need longer than the default timeout. */
  slowCommands: string;
  /** What to do about an image that can't be shown. */
  missingImage: string;
  /** One of a skill's files, as an example of what `readSkill` takes. */
  skillFile: string;
}

export interface ToolboxSettings {
  layout: WorkspaceLayout;
  commands: ToolboxCommands;
  wording: ToolboxWording;
}

export interface ToolboxContext {
  workspace: Workspace;
  signal: AbortSignal;
  clock: Clock;
  steps: StepCount;
  skills: Skill[];
  read: string[];
  /** The directory of the project that `write` and `edit` are held to, or undefined for all of it and the outputs directory. */
  scope: string | undefined;
  /** The tool the model calls to hand in its work, which is all it may call once time is up. */
  closingTool: string;
  /** What every string in every tool's result passes through before the model sees it, such as a redaction of the task's secrets. */
  filter?: ResultFilter;
}

export type ResultFilter = (text: string) => string;

export interface ToolOutput {
  message: string;
  images: ViewedImage[];
}

export interface ViewedImage {
  data: Uint8Array;
  mediaType: string;
}

export const writeInputSchema = z.object({
  path: z.string().describe("The file, relative to the project directory"),
  content: z.string().describe("The file's whole contents"),
});

export const editInputSchema = z.object({
  path: z.string().describe("The file, relative to the project directory"),
  oldText: z
    .string()
    .describe(
      "The exact text to replace, with enough around it to be found only once",
    ),
  newText: z.string().describe("The text to put in its place"),
  replaceAll: z
    .boolean()
    .describe(
      "Whether to replace every place the text is found, rather than requiring exactly one",
    ),
});

export const viewInputSchema = z.object({
  path: z
    .string()
    .describe("An image or a text file, relative to the project directory"),
});

export interface BashInput {
  command: string;
  timeoutSeconds: number | null;
}

export type WriteInput = z.infer<typeof writeInputSchema>;

export type EditInput = z.infer<typeof editInputSchema>;

export type ViewInput = z.infer<typeof viewInputSchema>;

export interface ReadSkillInput {
  name: string;
  file: string | null;
}

// WARNING: this is a type alias and not an interface, since only an alias can be passed where
// `generateText` takes its `ToolSet`, which is indexed by any string.
/** The tools a model works with in the sandbox. */
export type ToolboxTools = {
  bash: Tool<BashInput, ToolOutput>;
  write: Tool<WriteInput, ToolOutput>;
  edit: Tool<EditInput, ToolOutput>;
  view: Tool<ViewInput, ToolOutput>;
  readSkill: Tool<ReadSkillInput, ToolOutput>;
};

/** The toolbox's tools beside a loop's own, such as its closing tool. */
export type LoopTools<Own extends ToolSet> = ToolboxTools & Own;
