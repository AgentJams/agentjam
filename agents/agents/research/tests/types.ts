import type { stubSandbox, UpdateEvent } from "@agentjam/lib-testing";
import type { LanguageModelV4GenerateResult } from "@ai-sdk/provider";
import type { MockLanguageModelV4 } from "ai/test";
import type { IncomingMessage } from "node:http";

export type FakeSandbox = ReturnType<typeof stubSandbox>;

/** What one run of `res` printed and how it exited. */
export interface ResRun {
  code: number;
  stdout: string;
  stderr: string;
}

/** A project directory `res` runs in, made in a temporary directory for one test. */
export interface ResProject {
  home: string;
  project: string;
  python: (args: string[], env?: Record<string, string>) => Promise<ResRun>;
  res: (args: string[], env?: Record<string, string>) => Promise<ResRun>;
  read: (path: string) => string;
  write: (path: string, text: string) => void;
}

/** A request the fixture site received, as `res` sent it. */
export interface SeenRequest {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: string;
}

/** A response the fixture site gives for one path. */
export interface SitePage {
  status?: number;
  type: string;
  body: string | Uint8Array;
}

/** A site on localhost that serves fixtures and records what was asked of it. */
export interface FixtureSite {
  url: (path: string) => string;
  pages: Map<string, SitePage>;
  seen: SeenRequest[];
  close: () => Promise<void>;
}

/** A model whose replies a test queues up, each call taking the next. */
export interface ScriptedModel {
  model: MockLanguageModelV4;
  steps: LanguageModelV4GenerateResult[];
}

/** The model that answers for each role of a research task, all of which run on the one model the task chose. */
export interface Crew {
  director: MockLanguageModelV4;
  researcher: MockLanguageModelV4;
  reviewer: MockLanguageModelV4;
  classifier: MockLanguageModelV4;
}

/** What a fake research sandbox answers `res` with, which a test sets before the research runs. */
export interface FakeResearch {
  sandbox: FakeSandbox;
  /** What each `res cite check` of a file finds, one list of problems per call, after which it finds none. */
  citeProblems: Map<string, string[][]>;
  /** The project an unpacked `research-project.zip` holds, by path, or undefined when `res unpack` fails. */
  packed: Record<string, string> | undefined;
  /** Whether `res pack` succeeds. */
  packs: boolean;
  /** The exports that `test` finds older than the report, one answer per call. */
  staleExports: boolean[];
  file: (path: string) => string | undefined;
  write: (path: string, text: string) => void;
}

/** A Deep Research task a test proposed, with what the requester received from it. */
export interface ResearchRun {
  taskId: string;
  report: string;
  files: string[];
  updates: string[];
  steps: UpdateEvent[];
}
