import {
  startClock,
  Toolbox,
  Workbench,
  WorkspaceCommands,
  type ToolboxContext,
} from "@agentjam/lib-harness";
import { Template } from "e2b";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { stubSandbox } from "../src/utils.js";

const LAYOUT = {
  root: "/home/user",
  project: "/home/user/project",
  skills: "/home/user/skills",
  uploads: "/home/user/uploads",
  outputs: "/home/user/outputs",
};

const workbench = new Workbench({
  template: {
    name: "agentjam-test",
    definition: Template().fromImage("ubuntu:24.04"),
    cpuCount: 2,
    memoryMB: 2048,
    directory: tmpdir(),
  },
  layout: LAYOUT,
  envs: {},
  timeoutMs: 60_000,
  maxDeliveryBytes: 1000,
});

const toolbox = new Toolbox({
  layout: LAYOUT,
  commands: WorkspaceCommands,
  wording: {
    bash: "The sandbox is offline.",
    view: "Shows a file",
    slowCommands: "Builds need more",
    missingImage: "Make it first.",
    skillFile: "references/guide.md",
  },
});

const context = (workspace: ToolboxContext["workspace"]): ToolboxContext => ({
  workspace,
  signal: new AbortController().signal,
  clock: startClock(
    {
      targetMs: 60_000,
      ceilingMs: 120_000,
      maxCents: 100,
      pricedAt: "gpt-6-luna",
    },
    "gpt-6-luna",
  ),
  steps: { used: 0, max: 10 },
  skills: [],
  read: [],
  scope: undefined,
  closingTool: "finish",
});

describe("stubSandbox", () => {
  it("opens the fake workspace on any workbench and answers its commands with handlers", async () => {
    const sandbox = stubSandbox();

    sandbox.on(/^dev check/, () => ({ exitCode: 1, output: "2 tests failed" }));

    const workspace = await workbench.open("task");

    expect(workspace).toBe(sandbox.workspace);

    expect(
      await workbench.run(
        workspace,
        "dev check",
        1000,
        new AbortController().signal,
      ),
    ).toEqual({ exitCode: 1, output: "2 tests failed" });

    expect(
      await workbench.run(workspace, "ls", 1000, new AbortController().signal),
    ).toEqual({ exitCode: 0, output: "" });

    expect(sandbox.commands).toEqual(["dev check", "ls"]);
  });

  it("keeps the files a workbench and a toolbox write, and reads them back", async () => {
    const sandbox = stubSandbox();
    const workspace = await workbench.open("task");
    const tools = toolbox.tools(context(workspace));

    await workbench.writeFile(workspace, "notes.md", "first");

    await tools.write.execute!(
      { path: "report.md", content: "# Report\n" },
      { toolCallId: "call", messages: [], context: undefined },
    );

    expect(await workbench.readFile(workspace, "notes.md")).toBe("first");
    expect(await workbench.readFile(workspace, "missing.md")).toBeUndefined();

    expect(sandbox.files.get("/home/user/project/report.md")).toBe(
      "# Report\n",
    );
  });

  it("delivers what a toolbox writes to the outputs directory", async () => {
    stubSandbox();

    const workspace = await workbench.open("task");
    const tools = toolbox.tools(context(workspace));

    const task = {
      deliver: vi.fn().mockResolvedValue(undefined),
      update: vi.fn().mockResolvedValue(undefined),
      signal: new AbortController().signal,
    };

    await tools.write.execute!(
      { path: `${LAYOUT.outputs}/chart.csv`, content: "a,b\n" },
      { toolCallId: "call", messages: [], context: undefined },
    );

    const outputs = await workbench.deliverOutputs(workspace, task);

    expect(outputs.delivered).toEqual([{ name: "chart.csv", bytes: 4 }]);
    expect(task.deliver).toHaveBeenCalledOnce();
  });

  it("empties the outputs directory, and nothing else, when asked", async () => {
    const sandbox = stubSandbox();

    sandbox.files.set(`${LAYOUT.outputs}/chart.csv`, "a,b\n");
    sandbox.files.set(`${LAYOUT.project}/notes.md`, "kept");

    await WorkspaceCommands.emptyDir(sandbox.workspace.sandbox, LAYOUT.outputs);

    expect([...sandbox.files.keys()]).toEqual([`${LAYOUT.project}/notes.md`]);
  });

  it("spies on skill uploads, and closes without billing unless asked to close for real", async () => {
    stubSandbox();

    const workspace = await workbench.open("task");

    const task = { incrementCost: vi.fn() };

    await workbench.uploadSkills(workspace, []);
    await workbench.close(workspace, task);

    expect(Workbench.prototype.uploadSkills).toHaveBeenCalledWith(
      workspace,
      [],
    );

    expect(task.incrementCost).not.toHaveBeenCalled();
  });

  it("bills the fake's runtime to the task a real close is given", async () => {
    vi.useFakeTimers({ now: 0 });

    const sandbox = stubSandbox({ realClose: true });
    const workspace = await workbench.open("task");

    const task = { incrementCost: vi.fn() };

    vi.advanceTimersByTime(10 * 60_000);
    await workbench.close(workspace, task);
    vi.useRealTimers();

    expect(WorkspaceCommands.kill).toHaveBeenCalledWith(
      sandbox.workspace.sandbox,
    );

    expect(task.incrementCost).toHaveBeenCalledWith(expect.any(Number));
    expect(task.incrementCost.mock.calls[0]![0]).toBeGreaterThan(0);
  });
});
