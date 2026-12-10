import {
  uploadNames,
  type BilledTask,
  type Outputs,
  type SkippedUpload,
} from "@agentjam/lib-harness";
import type { Artifact, IncomingTask, RemoteFile } from "@agentjam/sdk";
import { createHmac } from "node:crypto";
import { vi } from "vitest";
import type { z } from "zod";
import type {
  BlindReviewResult,
  BootOptions,
  CodingRunOptions,
  CodingRunResult,
  CommandOutput,
  ListedFile,
  SandboxFile,
} from "../src/sandbox/types.js";
import { memoryCapped } from "../src/sandbox/utils.js";
import type { SessionBackup } from "../src/sessionBackups/types.js";

export const WEBHOOK_SECRET = "webhook-secret";

export const signedDelivery = (
  event: string,
  payload: object,
  secret = WEBHOOK_SECRET,
  deliveryId = "delivery-1",
) => {
  const body = JSON.stringify(payload);
  const signature = createHmac("sha256", secret).update(body).digest("hex");

  return {
    headers: {
      "x-github-event": event,
      "x-github-delivery": deliveryId,
      "x-hub-signature-256": `sha256=${signature}`,
    },
    body,
  };
};

export const REPOSITORY = {
  id: 42,
  fullName: "acme/widgets",
  defaultBranch: "main",
};

export const USER = { id: 7, login: "alice", name: "Alice" };

/**
 * Builds a stand-in for `CodingSandbox` whose pi run ends with `run` and leaves `files` behind.
 *
 * @param files The JSON and text pi writes, keyed by path in the sandbox.
 * @param run How pi's run ends.
 * @return The fake sandbox, with a mock for each method the agent calls.
 */
export const fakeSandbox = (
  files: Record<string, unknown> = {},
  run: Partial<CodingRunResult> = {},
) => {
  const writeFiles = vi.fn(async (_files: SandboxFile[]) => {});

  return {
    fromSnapshot: false,
    template: "template-1",
    keepsSession: true,
    continuesEarlierSession: vi.fn(async () => false),
    forksSession: vi.fn(async () => false),
    holdsSession: vi.fn(async (_id: string) => true),
    sessionBackup: vi.fn(
      async (): Promise<SessionBackup | undefined> => undefined,
    ),
    restoreSession: vi.fn(async (_backup: SessionBackup) => {}),
    checkout: vi.fn(async () => {}),
    code: vi.fn(
      async (_options: CodingRunOptions): Promise<CodingRunResult> => ({
        summary: "Done.",
        failure: undefined,
        commitCount: 0,
        question: undefined,
        gate: undefined,
        ...run,
      }),
    ),
    review: vi.fn(
      async (_options: CodingRunOptions): Promise<BlindReviewResult> => ({
        summary: "Reviewed.",
        failure: undefined,
        acceptance: undefined,
        review: undefined,
      }),
    ),
    readJsonFile: vi.fn(async (path: string, schema: z.ZodType) => {
      const parsed = schema.safeParse(files[path]);

      return parsed.success ? parsed.data : undefined;
    }),
    readTextFile: vi.fn(async (path: string) => {
      const text = files[path];

      return typeof text === "string" ? text : undefined;
    }),
    listFiles: vi.fn(async (_directory: string): Promise<ListedFile[]> => []),
    deliverOutputs: vi.fn(async (_task: IncomingTask): Promise<Outputs> => ({
      delivered: [],
      skipped: [],
    })),
    readBytes: vi.fn(
      async (
        _path: string,
        _maxBytes: number,
      ): Promise<Uint8Array<ArrayBuffer> | undefined> => undefined,
    ),
    readStream: vi.fn(
      (_path: string, _maxBytes: number): AsyncIterable<Uint8Array> =>
        (async function* () {})(),
    ),
    writeFiles,
    upload: vi.fn(
      async (
        uploads: RemoteFile[],
        directory: string,
        _signal: AbortSignal,
      ) => {
        const names = uploadNames(uploads);

        for (const [index, upload] of uploads.entries()) {
          await writeFiles([
            { path: `${directory}/${names[index]}`, data: upload.stream() },
          ]);
        }

        return {
          taken: uploads.map(({ name }, index) => ({
            name,
            path: `${directory}/${names[index]}`,
            bytes: 0,
          })),
          skipped: [] as SkippedUpload[],
        };
      },
    ),
    replaceDirectory: vi.fn(
      async (_directory: string, _files: SandboxFile[]) => {},
    ),
    unpack: vi.fn(async (_archive: string, _directory: string) => true),
    checkpoint: {
      sandboxId: "sandbox-1",
      sandboxStartedAt: new Date(0),
      template: "template-1",
      baseSha: "base123",
      checkoutSha: "head123",
    },
    commitCountSinceCheckout: vi.fn(async () => run.commitCount ?? 0),
    headSha: vi.fn(async () => "head123"),
    push: vi.fn(async () => "abc123"),
    branchHead: vi.fn(async (_branch: string) => "head123"),
    pushBranch: vi.fn(
      async (_token: string, _branch: string, _pushedSha: string | undefined) =>
        "abc123",
    ),
    switchBranch: vi.fn(async (_branch: string, _baseBranch: string) => {}),
    keepAlive: vi.fn(async () => {}),
    snapshot: vi.fn(async () => "snapshot-1"),
    keep: vi.fn(async (_task: IncomingTask) => true),
    close: vi.fn(async (_task: BilledTask) => {}),
  };
};

export type FakeSandbox = ReturnType<typeof fakeSandbox>;

export const fakeRemote = (
  answer: (command: string) => Partial<CommandOutput> | undefined = () =>
    undefined,
) => ({
  sandboxId: "sandbox-1",
  commands: {
    list: vi.fn(async () => []),
    kill: vi.fn(async () => true),
    run: vi.fn(async (command: string, _options?: object) => ({
      exitCode: 0,
      stdout: command.includes("rev-parse") ? "head123\n" : "",
      stderr: "",
      ...answer(command),
    })),
  },
  files: {
    write: vi.fn(async (_files: SandboxFile[] | string, _data?: unknown) => []),
    read: vi.fn(async (_path: string): Promise<string> => {
      throw new Error("No such file");
    }),
    rename: vi.fn(async (_from: string, _to: string) => ({})),
    makeDir: vi.fn(async (_path: string) => true),
    remove: vi.fn(async (_path: string) => {}),
  },
  setTimeout: vi.fn(async () => {}),
  createSnapshot: vi.fn(async () => ({ snapshotId: "snapshot-1" })),
  pause: vi.fn(async () => true),
  kill: vi.fn(async () => true),
});

export type FakeRemote = ReturnType<typeof fakeRemote>;

export const remoteCommands = (remote: FakeRemote) =>
  remote.commands.run.mock.calls.map(([command]) => command);

export const isPiRun = (command: string) =>
  command.startsWith(memoryCapped("pi "));

export const BOOT_OPTIONS: BootOptions = {
  taskId: "task-1",
  chain: "task-1",
  snapshotId: undefined,
  repository: "acme/widgets",
  baseBranch: "main",
  branch: "agentjam/12345678",
  target: { kind: "new", stackedOn: undefined },
  rewritable: true,
  user: USER,
  model: "claude-opus-5-5",
  thinkingLevel: "medium",
  job: "pullRequest",
  session: { id: "task-1", forkFrom: undefined },
  keepsLedger: false,
  maxPullRequests: 1,
  branchPushed: false,
  secrets: [],
};

export const textArtifact = (artifacts: Artifact[], name: string) => {
  const found = artifacts.find(
    (artifact) => artifact.type === "text" && artifact.name === name,
  );

  if (found?.type !== "text") {
    throw new Error(`Expected a text artifact named ${name}`);
  }

  return found.text;
};
