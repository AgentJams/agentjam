import { sandboxCostCents } from "@agentjam/lib-costs";
import type { IncomingTask } from "@agentjam/sdk";
import { Sandbox, SandboxError, Template, type SandboxInfo } from "e2b";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TemplateServices } from "../src/template/services.js";
import { WorkspaceCommands } from "../src/workspace/commands.js";
import {
  KEEP_PAUSE_DELAY_MS,
  MIN_RESUMED_TIMEOUT_MS,
} from "../src/workspace/constants.js";
import { Workbench } from "../src/workspace/services.js";
import type { SandboxTask, Workspace } from "../src/workspace/types.js";
import { shellQuote, shortened } from "../src/workspace/utils.js";
import { fakeE2bSandbox, fakeTask, LAYOUT } from "./fakes.js";

const TIMEOUT_MS = 55 * 60_000;
const VCPUS = 4;
const MEMORY_MB = 4096;

const TEMPLATE = {
  name: "agentjam-test",
  definition: Template().fromImage("ubuntu:24.04").aptInstall(["ripgrep"]),
  cpuCount: VCPUS,
  memoryMB: MEMORY_MB,
  directory: tmpdir(),
  buildCommand: "pnpm --filter agentjam-test template:build",
};

const KEPT_FOR_MS = 24 * 60 * 60_000;

const workbench = (keptForMs?: number) =>
  new Workbench({
    template: TEMPLATE,
    layout: LAYOUT,
    envs: { NO_COLOR: "1" },
    timeoutMs: TIMEOUT_MS,
    maxDeliveryBytes: 1000,
    ...(keptForMs !== undefined && { keptForMs }),
  });

const sandboxInfo = (
  sandboxId: string,
  metadata: Record<string, string>,
  startedAt = new Date(),
) => ({ sandboxId, metadata, startedAt }) as SandboxInfo;

const markerPath = (file: string) => `${LAYOUT.root}/.workbench/${file}`;

const stubCommands = () => {
  vi.spyOn(WorkspaceCommands, "kill").mockResolvedValue(undefined);

  return {
    create: vi
      .spyOn(WorkspaceCommands, "create")
      .mockResolvedValue(fakeE2bSandbox()),
    makeDir: vi
      .spyOn(WorkspaceCommands, "makeDir")
      .mockResolvedValue(undefined),
    pause: vi.spyOn(WorkspaceCommands, "pause").mockResolvedValue(undefined),
    resume: vi.spyOn(WorkspaceCommands, "resume").mockResolvedValue(undefined),
  };
};

const sandboxTask = (overrides: Partial<SandboxTask> = {}) => {
  const { task: billed, incrementCost } = fakeTask();

  const task = {
    ...billed,
    id: "second",
    chain: { root: "root" },
    previous: undefined,
    resumed: false,
    scheduleId: undefined,
    handedOver: false,
    ...overrides,
  } as SandboxTask;

  return { task, incrementCost };
};

const followUp = { previous: { id: "first" } } as Partial<SandboxTask>;

const keptWorkspace = (): Workspace => ({
  sandbox: fakeE2bSandbox("kept"),
  runningSince: Date.now(),
  billedSeconds: 0,
  keepable: true,
});

afterEach(() => {
  vi.useRealTimers();
});

describe("opening a workspace", () => {
  it("makes the project directory, which every command runs in, and the outputs directory", async () => {
    const commands = stubCommands();
    const workspace = await workbench().open("task");

    expect(commands.makeDir.mock.calls).toEqual([
      [workspace.sandbox, LAYOUT.project],
      [workspace.sandbox, LAYOUT.outputs],
    ]);
  });

  it("kills the sandbox when its project directory can't be made", async () => {
    const commands = stubCommands();

    commands.makeDir.mockRejectedValue(new Error("Permission denied"));

    await expect(workbench().open("task")).rejects.toThrow("Permission denied");

    expect(WorkspaceCommands.kill).toHaveBeenCalledWith(
      await commands.create.mock.results[0]!.value,
    );
  });
});

describe("workspace billing", () => {
  it("bills only the time the sandbox ran, leaving out the time it was paused", async () => {
    vi.useFakeTimers({ now: 0 });
    const bench = workbench();
    const commands = stubCommands();
    const { task, incrementCost } = fakeTask();
    const workspace = await bench.open("task");

    vi.advanceTimersByTime(60_000);

    const reply = await bench.whilePaused(
      workspace,
      new AbortController().signal,
      async () => {
        vi.advanceTimersByTime(30 * 60_000);

        return "approve";
      },
    );

    vi.advanceTimersByTime(30_000);
    await bench.close(workspace, task);

    expect(reply).toBe("approve");
    expect(commands.pause).toHaveBeenCalledTimes(1);

    expect(commands.resume).toHaveBeenCalledWith(
      workspace.sandbox,
      TIMEOUT_MS - 60_000,
    );

    expect(incrementCost).toHaveBeenCalledWith(
      sandboxCostCents(90, VCPUS, MEMORY_MB / 1024),
    );
  });

  it("resumes with at least a minute left, however long the sandbox already ran", async () => {
    vi.useFakeTimers({ now: 0 });
    const bench = workbench();
    const commands = stubCommands();
    const workspace = await bench.open("task");

    vi.advanceTimersByTime(TIMEOUT_MS);

    await bench.whilePaused(
      workspace,
      new AbortController().signal,
      async () => undefined,
    );

    expect(commands.resume).toHaveBeenCalledWith(
      workspace.sandbox,
      MIN_RESUMED_TIMEOUT_MS,
    );
  });

  it("leaves a canceled task's sandbox paused for close to kill", async () => {
    vi.useFakeTimers({ now: 0 });
    const bench = workbench();
    const commands = stubCommands();
    const { task, incrementCost } = fakeTask();
    const workspace = await bench.open("task");
    const controller = new AbortController();

    vi.advanceTimersByTime(10_000);

    const waiting = bench.whilePaused(
      workspace,
      controller.signal,
      async () => {
        vi.advanceTimersByTime(60_000);
        controller.abort();
        throw new Error("Canceled");
      },
    );

    await expect(waiting).rejects.toThrow("Canceled");

    await bench.close(workspace, task);

    expect(commands.resume).not.toHaveBeenCalled();

    expect(incrementCost).toHaveBeenCalledWith(
      sandboxCostCents(10, VCPUS, MEMORY_MB / 1024),
    );
  });

  it("reopens an earlier attempt's sandbox, billing the runtime that attempt recorded", async () => {
    vi.useFakeTimers({ now: 0 });
    const bench = workbench();
    const sandbox = fakeE2bSandbox("earlier");

    vi.spyOn(WorkspaceCommands, "list")
      .mockResolvedValueOnce([sandboxInfo("earlier", { taskId: "task" })])
      .mockResolvedValue([]);

    vi.spyOn(WorkspaceCommands, "readText").mockRejectedValue(
      new Error("No such file"),
    );

    const connect = vi
      .spyOn(WorkspaceCommands, "connect")
      .mockResolvedValue(sandbox);

    const killLeftovers = vi
      .spyOn(WorkspaceCommands, "killLeftovers")
      .mockResolvedValue(undefined);

    const setTimeout = vi
      .spyOn(WorkspaceCommands, "setTimeout")
      .mockResolvedValue(undefined);

    const workspace = (await bench.reopen("task"))!;

    await bench.carryOver(workspace, 600);
    vi.advanceTimersByTime(30_000);

    expect(connect).toHaveBeenCalledWith("earlier", MIN_RESUMED_TIMEOUT_MS);
    expect(killLeftovers).toHaveBeenCalledWith(sandbox);
    expect(setTimeout).toHaveBeenCalledWith(sandbox, TIMEOUT_MS - 600_000);
    expect(bench.runtimeSeconds(workspace)).toBe(630);
    expect(await bench.reopen("task")).toBeUndefined();
  });
});

describe("keeping a workspace for a follow-up", () => {
  it("opens a chain's sandbox to pause at its timeout, and keeps it for the next task", async () => {
    const commands = stubCommands();
    const write = vi.spyOn(WorkspaceCommands, "write").mockResolvedValue();

    const setTimeout = vi
      .spyOn(WorkspaceCommands, "setTimeout")
      .mockResolvedValue(undefined);

    const { task, incrementCost } = fakeTask();
    const bench = workbench(KEPT_FOR_MS);
    const workspace = await bench.open("task", undefined, { chain: "root" });

    expect(commands.create).toHaveBeenCalledWith(
      await bench.templateName(),
      {
        taskId: "task",
        chain: "root",
        keepable: "true",
        workbench: "agentjam-test",
      },
      { NO_COLOR: "1" },
      TIMEOUT_MS,
      undefined,
      true,
      TEMPLATE.buildCommand,
    );

    expect(await bench.keep(workspace, "task", task)).toBe(true);

    expect(write).toHaveBeenCalledWith(workspace.sandbox, [
      { path: markerPath("owner.txt"), data: "task" },
    ]);

    expect(write).toHaveBeenCalledWith(workspace.sandbox, [
      { path: markerPath("kept-task"), data: "task" },
    ]);

    expect(setTimeout).toHaveBeenCalledWith(
      workspace.sandbox,
      KEEP_PAUSE_DELAY_MS,
    );

    expect(WorkspaceCommands.kill).not.toHaveBeenCalled();
    expect(incrementCost).toHaveBeenCalledOnce();
  });

  it("closes a workspace a workbench that keeps none was asked to keep", async () => {
    const commands = stubCommands();
    const { task, incrementCost } = fakeTask();
    const bench = workbench();
    const workspace = await bench.open("task", undefined, { chain: "root" });

    expect(commands.create.mock.calls[0]![1]).toEqual({ taskId: "task" });
    expect(await bench.keep(workspace, "task", task)).toBe(false);
    expect(WorkspaceCommands.kill).toHaveBeenCalledWith(workspace.sandbox);
    expect(incrementCost).toHaveBeenCalledOnce();
  });

  it("adopts the sandbox the earlier task kept, only once", async () => {
    const sandbox = fakeE2bSandbox("kept");
    const bench = workbench(KEPT_FOR_MS);

    const list = vi
      .spyOn(WorkspaceCommands, "list")
      .mockResolvedValue([sandboxInfo("kept", { chain: "root" })]);

    vi.spyOn(WorkspaceCommands, "connect").mockResolvedValue(sandbox);
    vi.spyOn(WorkspaceCommands, "write").mockResolvedValue();

    const rename = vi
      .spyOn(WorkspaceCommands, "rename")
      .mockResolvedValueOnce()
      .mockRejectedValue(new Error("No such file"));

    const setTimeout = vi
      .spyOn(WorkspaceCommands, "setTimeout")
      .mockResolvedValue(undefined);

    const emptyDir = vi
      .spyOn(WorkspaceCommands, "emptyDir")
      .mockResolvedValue(undefined);

    const adopted = await bench.adopt("root", "first", "second");

    expect(adopted).toMatchObject({ sandbox, keepable: true });
    expect(emptyDir).toHaveBeenCalledExactlyOnceWith(sandbox, LAYOUT.outputs);

    expect(list).toHaveBeenCalledWith({
      chain: "root",
      keepable: "true",
      workbench: "agentjam-test",
    });

    expect(rename).toHaveBeenCalledWith(
      sandbox,
      markerPath("kept-first"),
      markerPath("claimed.txt"),
    );

    expect(WorkspaceCommands.write).toHaveBeenCalledWith(sandbox, [
      { path: markerPath("owner.txt"), data: "second" },
    ]);

    expect(setTimeout).toHaveBeenCalledWith(sandbox, TIMEOUT_MS);
    expect(await bench.adopt("root", "first", "third")).toBeUndefined();
  });

  it("leaves a sandbox near the end of its keep to the sweep, which shuts down the expired", async () => {
    const bench = workbench(KEPT_FOR_MS);
    const old = new Date(Date.now() - KEPT_FOR_MS - 1000);
    const nearlyOld = new Date(Date.now() - KEPT_FOR_MS + 60_000);

    vi.spyOn(WorkspaceCommands, "list").mockResolvedValue([
      sandboxInfo("nearly", { chain: "root" }, nearlyOld),
    ]);

    vi.spyOn(WorkspaceCommands, "listPaused").mockResolvedValue([
      sandboxInfo("old", {}, old),
      sandboxInfo("nearly", {}, nearlyOld),
    ]);

    const connect = vi.spyOn(WorkspaceCommands, "connect");

    const killById = vi
      .spyOn(WorkspaceCommands, "killById")
      .mockResolvedValue(undefined);

    expect(await bench.adopt("root", "first", "second")).toBeUndefined();
    expect(connect).not.toHaveBeenCalled();
    expect(await bench.sweepKept()).toBe(1);
    expect(killById).toHaveBeenCalledWith("old");
  });

  it("only adopts a kept sandbox carrying the task's tags that passes its check, which runs before the claim", async () => {
    const sandbox = fakeE2bSandbox("kept");
    const bench = workbench(KEPT_FOR_MS);
    const accepts = vi.fn().mockResolvedValue(false);

    const list = vi
      .spyOn(WorkspaceCommands, "list")
      .mockResolvedValue([sandboxInfo("kept", { chain: "root" })]);

    vi.spyOn(WorkspaceCommands, "connect").mockResolvedValue(sandbox);
    const rename = vi.spyOn(WorkspaceCommands, "rename");

    const adopted = await bench.adopt("root", "first", "second", {
      tags: { network: "https://example.com" },
      accepts,
    });

    expect(adopted).toBeUndefined();
    expect(accepts).toHaveBeenCalledWith(sandbox);
    expect(rename).not.toHaveBeenCalled();

    expect(list).toHaveBeenCalledWith({
      network: "https://example.com",
      chain: "root",
      keepable: "true",
      workbench: "agentjam-test",
    });
  });
});

describe("the follow-up convention", () => {
  it("reopens the sandbox a resumed task's earlier attempt left, before adopting any", async () => {
    const bench = workbench(KEPT_FOR_MS);
    const workspace = keptWorkspace();
    const reopen = vi.spyOn(bench, "reopen").mockResolvedValue(workspace);
    const adopt = vi.spyOn(bench, "adopt");
    const { task } = sandboxTask({ ...followUp, resumed: true });

    expect(await bench.forTask(task)).toEqual({
      workspace,
      origin: "reopened",
    });

    expect(reopen).toHaveBeenCalledWith("second", "root");
    expect(adopt).not.toHaveBeenCalled();
  });

  it("adopts the sandbox the task it follows up on kept when a resumed task's own can't be reopened", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    const bench = workbench(KEPT_FOR_MS);
    const workspace = keptWorkspace();
    const { task } = sandboxTask({ ...followUp, resumed: true });

    vi.spyOn(bench, "reopen").mockRejectedValue(new Error("E2B is down"));
    vi.spyOn(bench, "adopt").mockResolvedValue(workspace);

    expect(await bench.forTask(task)).toEqual({
      workspace,
      origin: "adopted",
    });
  });

  it("adopts the sandbox the task it follows up on kept, with the tags and check it's given", async () => {
    const bench = workbench(KEPT_FOR_MS);
    const workspace = keptWorkspace();
    const adopt = vi.spyOn(bench, "adopt").mockResolvedValue(workspace);
    const accepts = vi.fn().mockResolvedValue(true);
    const tags = { network: "https://example.com" };
    const { task } = sandboxTask(followUp);

    expect(await bench.forTask(task, undefined, { tags, accepts })).toEqual({
      workspace,
      origin: "adopted",
    });

    expect(adopt).toHaveBeenCalledWith("root", "first", "second", {
      tags,
      accepts,
    });
  });

  it("adopts from the task it's told to in place of the one it follows up on, and from none when told so", async () => {
    const bench = workbench(KEPT_FOR_MS);
    const adopt = vi.spyOn(bench, "adopt").mockResolvedValue(undefined);
    vi.spyOn(bench, "open").mockResolvedValue(keptWorkspace());
    const { task } = sandboxTask(followUp);

    await bench.forTask(task, undefined, { adopts: "reviewed" });
    await bench.forTask(task, undefined, { adopts: false });

    expect(adopt).toHaveBeenCalledOnce();

    expect(adopt).toHaveBeenCalledWith(
      "root",
      "reviewed",
      "second",
      expect.anything(),
    );
  });

  it("opens a sandbox kept for the chain when the earlier one is gone or can't be adopted", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    const bench = workbench(KEPT_FOR_MS);
    const workspace = keptWorkspace();
    const network = { allowOut: ["example.com"] };
    const tags = { network: "https://example.com" };
    const open = vi.spyOn(bench, "open").mockResolvedValue(workspace);
    const { task } = sandboxTask(followUp);

    vi.spyOn(bench, "adopt").mockRejectedValue(new Error("E2B is down"));

    expect(
      await bench.forTask(task, network, { tags, snapshotId: "clean" }),
    ).toEqual({ workspace, origin: "opened" });

    expect(open).toHaveBeenCalledWith("second", network, {
      chain: "root",
      tags,
      snapshotId: "clean",
    });
  });

  it("opens a scheduled run's sandbox for no follow-up, and closes it once released", async () => {
    const commands = stubCommands();
    const bench = workbench(KEPT_FOR_MS);
    const { task, incrementCost } = sandboxTask({ scheduleId: "daily" });
    const { workspace, origin } = await bench.forTask(task);

    expect(origin).toBe("opened");
    expect(commands.create.mock.calls[0]![1]).toEqual({ taskId: "second" });
    expect(await bench.release(workspace, task)).toBe(false);
    expect(WorkspaceCommands.kill).toHaveBeenCalledWith(workspace.sandbox);
    expect(incrementCost).toHaveBeenCalledOnce();
  });

  it("keeps a one-off task's sandbox for its follow-ups once it's readied", async () => {
    const bench = workbench(KEPT_FOR_MS);
    const workspace = keptWorkspace();
    const keep = vi.spyOn(bench, "keep").mockResolvedValue(true);
    const beforeKeep = vi.fn().mockResolvedValue(undefined);
    const { task } = sandboxTask();

    expect(await bench.release(workspace, task, { beforeKeep })).toBe(true);

    expect(beforeKeep).toHaveBeenCalledWith(workspace);
    expect(keep).toHaveBeenCalledWith(workspace, "second", task);
  });

  it("closes a sandbox it couldn't ready to keep", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(WorkspaceCommands, "kill").mockResolvedValue(undefined);

    const bench = workbench(KEPT_FOR_MS);
    const workspace = keptWorkspace();
    const keep = vi.spyOn(bench, "keep");
    const beforeKeep = vi.fn().mockRejectedValue(new Error("Disk full"));
    const { task, incrementCost } = sandboxTask();

    expect(await bench.release(workspace, task, { beforeKeep })).toBe(false);

    expect(keep).not.toHaveBeenCalled();
    expect(WorkspaceCommands.kill).toHaveBeenCalledWith(workspace.sandbox);
    expect(incrementCost).toHaveBeenCalledOnce();
  });

  it("leaves a handed-over task's sandbox running for the attempt that resumes it", async () => {
    const kill = vi.spyOn(WorkspaceCommands, "kill");
    const bench = workbench(KEPT_FOR_MS);
    const keep = vi.spyOn(bench, "keep");
    const { task, incrementCost } = sandboxTask({ handedOver: true });

    expect(await bench.release(keptWorkspace(), task)).toBe(false);

    expect(keep).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
    expect(incrementCost).not.toHaveBeenCalled();
  });
});

describe("booting from a snapshot", () => {
  it("boots from the snapshot, stamping the tags", async () => {
    const commands = stubCommands();
    const restored = fakeE2bSandbox("restored");

    const restore = vi
      .spyOn(WorkspaceCommands, "restore")
      .mockResolvedValue(restored);

    const workspace = await workbench().open("task", undefined, {
      tags: { repository: "acme/app" },
      snapshotId: "clean",
    });

    expect(workspace).toMatchObject({ sandbox: restored, fromSnapshot: true });
    expect(commands.create).not.toHaveBeenCalled();

    expect(restore).toHaveBeenCalledWith(
      "clean",
      { taskId: "task", repository: "acme/app" },
      { NO_COLOR: "1" },
      TIMEOUT_MS,
      undefined,
      false,
    );
  });

  it("boots from the template when the snapshot is gone", async () => {
    const commands = stubCommands();
    vi.spyOn(WorkspaceCommands, "restore").mockResolvedValue(undefined);

    const workspace = await workbench().open("task", undefined, {
      snapshotId: "deleted",
    });

    expect(workspace.fromSnapshot).toBe(false);
    expect(commands.create).toHaveBeenCalledOnce();
  });
});

describe("workspace commands", () => {
  it("rounds a fractional timeout up to whole milliseconds, which E2B's deadline header requires", async () => {
    const run = vi
      .fn()
      .mockResolvedValue({ exitCode: 0, stdout: " built \n", stderr: "" });

    const sandbox = { commands: { run } } as unknown as Sandbox;

    const outcome = await WorkspaceCommands.shell(
      sandbox,
      "true",
      LAYOUT.project,
      120_999.00000000001,
      new AbortController().signal,
    );

    expect(run).toHaveBeenCalledWith(
      "true",
      expect.objectContaining({ cwd: LAYOUT.project, timeoutMs: 121_000 }),
    );

    expect(outcome).toEqual({ exitCode: 0, output: "built" });
  });

  it("keeps the start and the end of a long output", () => {
    const output = shortened(`start${"x".repeat(10_000)}end`);

    expect(output).toMatch(/^start/);
    expect(output).toMatch(/end$/);
    expect(output).toContain("[2008 characters left out]");
  });

  it("quotes a value for the shell", () => {
    expect(shellQuote("it's here; rm -rf /")).toBe(`'it'\\''s here; rm -rf /'`);
  });

  it("keeps a sandbox offline unless it is told what the sandbox may reach", async () => {
    const create = vi
      .spyOn(Sandbox, "create")
      .mockResolvedValue(fakeE2bSandbox());

    const network = { allowOut: ["api.example.com"] };

    await WorkspaceCommands.create(
      "agentjam-test:abc",
      { taskId: "task" },
      { NO_COLOR: "1" },
      TIMEOUT_MS,
      undefined,
      false,
    );

    await WorkspaceCommands.create(
      "agentjam-test:abc",
      { taskId: "task" },
      {},
      TIMEOUT_MS,
      network,
      true,
    );

    expect(create.mock.calls[0]).toEqual([
      "agentjam-test:abc",
      {
        timeoutMs: TIMEOUT_MS,
        envs: { NO_COLOR: "1" },
        metadata: { taskId: "task" },
        allowInternetAccess: false,
      },
    ]);

    expect(create.mock.calls[1]![1]).toEqual({
      timeoutMs: TIMEOUT_MS,
      envs: {},
      metadata: { taskId: "task" },
      network,
      lifecycle: { onTimeout: "pause", autoResume: false },
    });
  });

  it("names the template's build command when its build doesn't exist", async () => {
    const missing = Object.assign(new SandboxError("template not found"), {
      statusCode: 404,
    });

    vi.spyOn(Sandbox, "create").mockRejectedValue(missing);

    await expect(
      WorkspaceCommands.create(
        "agentjam-test:abc",
        {},
        {},
        TIMEOUT_MS,
        undefined,
        false,
        TEMPLATE.buildCommand,
      ),
    ).rejects.toThrow(
      `The sandbox template agentjam-test:abc isn't built yet; build it with ${TEMPLATE.buildCommand}`,
    );
  });
});

describe("workbench", () => {
  it("opens sandboxes from the tagged template with the workbench's environment", async () => {
    const bench = workbench();
    const { create } = stubCommands();

    await bench.open("task");

    expect(await bench.templateTag()).toBe(
      await TemplateServices.tag(TEMPLATE),
    );

    expect(await bench.templateName()).toBe(
      `agentjam-test:${await bench.templateTag()}`,
    );

    expect(create).toHaveBeenCalledWith(
      await bench.templateName(),
      { taskId: "task" },
      { NO_COLOR: "1" },
      TIMEOUT_MS,
      undefined,
      false,
      TEMPLATE.buildCommand,
    );
  });

  it("runs the agent's own scripts in the project, and reads and writes its files", async () => {
    const bench = workbench();

    const workspace = {
      sandbox: fakeE2bSandbox(),
      runningSince: 0,
      billedSeconds: 0,
    };

    const shell = vi
      .spyOn(WorkspaceCommands, "shell")
      .mockResolvedValue({ exitCode: 0, output: "ok" });

    const write = vi
      .spyOn(WorkspaceCommands, "write")
      .mockResolvedValue(undefined);

    const signal = new AbortController().signal;

    vi.spyOn(WorkspaceCommands, "readText").mockRejectedValue(
      new Error("No file"),
    );

    await bench.run(workspace, "ls", 1000, signal);
    await bench.writeFile(workspace, "notes/plan.md", "# Plan");

    await bench.uploadSkills(workspace, [
      {
        name: "pacing",
        description: "How fast things move",
        body: "# Pacing",
        files: [{ path: "scripts/measure.py", text: "print('ok')" }],
      },
    ]);

    expect(shell).toHaveBeenCalledWith(
      workspace.sandbox,
      "ls",
      LAYOUT.project,
      1000,
      signal,
    );

    expect(write.mock.calls[0]![1]).toEqual([
      { path: `${LAYOUT.project}/notes/plan.md`, data: "# Plan" },
    ]);

    expect(write.mock.calls[1]![1].map(({ path }) => path)).toEqual([
      `${LAYOUT.skills}/pacing/SKILL.md`,
      `${LAYOUT.skills}/pacing/scripts/measure.py`,
    ]);

    expect(await bench.readFile(workspace, "missing.md")).toBeUndefined();
  });

  it("delivers a file from the project, and refuses one over the limit", async () => {
    const bench = workbench();

    const workspace = {
      sandbox: fakeE2bSandbox(),
      runningSince: 0,
      billedSeconds: 0,
    };

    const task = {
      deliver: vi.fn(async () => undefined),
    } as unknown as IncomingTask;

    const size = vi
      .spyOn(WorkspaceCommands, "size")
      .mockResolvedValueOnce(1000)
      .mockResolvedValueOnce(1001);

    const readStream = vi
      .spyOn(WorkspaceCommands, "readStream")
      .mockResolvedValue(new ReadableStream<Uint8Array>());

    const label = { name: "report.md", mimeType: "text/markdown" };

    expect(
      await bench.deliverFile(workspace, "out/report.md", label, task),
    ).toBe(1000);

    await expect(
      bench.deliverFile(workspace, "out/report.md", label, task),
    ).rejects.toThrow("over the 1000 byte artifact limit");

    expect(size).toHaveBeenCalledWith(
      workspace.sandbox,
      `${LAYOUT.project}/out/report.md`,
    );

    expect(readStream).toHaveBeenCalledOnce();
    expect(task.deliver).toHaveBeenCalledOnce();
  });
});
