import {
  WorkspaceCommands,
  type Clock,
  type ToolboxContext,
  type ToolOutput,
  type Upload,
  type Workspace,
  type WorkspaceLayout,
  type WorkspaceOrigin,
} from "@agentjam/lib-harness";
import {
  attachment,
  create,
  MemoryRelay,
  type IncomingTask,
  type LabeledContent,
} from "@agentjam/sdk";
import type { ToolSet } from "ai";
import type { Sandbox } from "e2b";
import { posix } from "node:path";
import { expect, vi } from "vitest";
import type { Probe, UploadAccess, Visit, Visitor } from "./types.js";

export const PROBE_NAME = "sandbox-probe";

export const MARKER = "PURPLE-HERON";

export const NOTES_NAME = "notes.md";

export const DATA_NAME = "data.csv";

export const NOTES = attachment(`The marker is ${MARKER}.`, {
  name: NOTES_NAME,
  mimeType: "text/markdown",
});

export const DATA = attachment("name,count\nheron,3\n", {
  name: DATA_NAME,
  mimeType: "text/csv",
});

const VISITOR_FILE = "visitor.txt";

const TOOL_OPTIONS = { toolCallId: "probe", messages: [] };

export const connectProbe = async <Found extends Visit>(
  visit: Visitor<Found>,
): Promise<Probe<Found>> => {
  const network = new MemoryRelay();
  const visits = new Map<string, Found>();

  const agent = await (
    await create({ name: PROBE_NAME, network })
  ).connect({
    onTask: async (task, self) => {
      visits.set(task.id, await visit(task, self));

      return "Visited the sandbox";
    },
  });

  const requester = await (
    await create({ name: "sandbox-requester", network })
  ).connect();

  return { agent, requester, visits, chains: new Set() };
};

export const proposeVisit = async <Found extends Visit>(
  probe: Probe<Found>,
  text: string,
  options: { attachments?: LabeledContent[]; follows?: string } = {},
) => {
  const task = await probe.requester.propose(PROBE_NAME, text, options);

  await task.result();

  const visit = probe.visits.get(task.id)!;
  probe.chains.add(visit.chain);

  return visit;
};

export const closeProbe = async ({ agent, requester, chains }: Probe) => {
  const sandboxes = await Promise.all(
    [...chains].map((chain) => WorkspaceCommands.list({ chain })),
  );

  await Promise.all(
    sandboxes
      .flat()
      .map(({ sandboxId }) =>
        WorkspaceCommands.killById(sandboxId).catch(() => {}),
      ),
  );

  await Promise.all([agent.close(), requester.close()]);
};

export const recordVisitor = async (
  sandbox: Sandbox,
  project: string,
  taskId: string,
) => {
  const path = posix.join(project, VISITOR_FILE);

  const left = await WorkspaceCommands.readText(sandbox, path).catch(
    () => undefined,
  );

  await WorkspaceCommands.write(sandbox, [{ path, data: taskId }]);

  return left;
};

export const constructVisit = (
  task: IncomingTask,
  workspace: Workspace,
  origin: WorkspaceOrigin,
  { left, files }: Pick<Visit, "left" | "files">,
): Visit => ({
  taskId: task.id,
  chain: task.chain.root,
  sandboxId: workspace.sandbox.sandboxId,
  origin,
  left,
  files,
});

export const constructToolContext = (
  workspace: Workspace,
  signal: AbortSignal,
): ToolboxContext => {
  const clock: Clock = {
    startedAt: Date.now(),
    pausedMs: 0,
    targetMs: 10 * 60_000,
    ceilingMs: 20 * 60_000,
    spentCents: 0,
    maxCents: 100,
    graceCents: 0,
  };

  return {
    workspace,
    signal,
    clock,
    steps: { used: 0, max: 10 },
    skills: [],
    read: [],
    scope: undefined,
    closingTool: "finish",
  };
};

const runTool = async (loopTool: unknown, input: unknown) => {
  const { execute } = loopTool as {
    execute: (
      input: unknown,
      options: typeof TOOL_OPTIONS,
    ) => Promise<ToolOutput>;
  };

  const { message } = await execute(input, TOOL_OPTIONS);

  return message;
};

export const checkUploadAccess = async (
  tools: ToolSet,
  layout: WorkspaceLayout,
  { path }: Upload,
): Promise<UploadAccess> => {
  const relative = posix.relative(layout.project, path);

  return {
    viewed: await runTool(tools.view, { path: relative }),
    written: await runTool(tools.write, {
      path: relative,
      content: "Overwritten",
    }),
    edited: await runTool(tools.edit, {
      path: relative,
      oldText: MARKER,
      newText: "Edited",
      replaceAll: false,
    }),
    viewedAgain: await runTool(tools.view, { path: relative }),
  };
};

export const expectReadOnly = (access: UploadAccess) => {
  expect(access.viewed).toContain(MARKER);
  expect(access.written).toContain("is outside the project");
  expect(access.edited).toContain("is outside the project");
  expect(access.viewedAgain).toContain(MARKER);
};

export const untilKept = (chain: string) =>
  vi.waitFor(
    async () =>
      expect(await WorkspaceCommands.listPaused({ chain })).toHaveLength(1),
    { timeout: 2 * 60_000, interval: 2000 },
  );

export const killKept = async (chain: string) => {
  const kept = await WorkspaceCommands.list({ chain });

  await Promise.all(
    kept.map(({ sandboxId }) => WorkspaceCommands.killById(sandboxId)),
  );
};

export const connectKept = async (chain: string) => {
  const [kept] = await WorkspaceCommands.list({ chain });

  return kept && WorkspaceCommands.connect(kept.sandboxId, 60_000);
};
