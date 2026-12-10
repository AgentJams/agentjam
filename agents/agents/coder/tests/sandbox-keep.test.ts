import { KEPT_FOR_MS, MIN_RESUMED_TIMEOUT_MS } from "@agentjam/lib-harness";
import type { IncomingTask } from "@agentjam/sdk";
import type * as E2b from "e2b";
import { Sandbox } from "e2b";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  OUTPUTS_DIRECTORY,
  SANDBOX_HOME,
  SANDBOX_TIMEOUT_MS,
  TEMPLATE_NAME,
} from "../src/sandbox/constants.js";
import { CodingSandbox, SandboxServices } from "../src/sandbox/services.js";
import { templateTag } from "../src/sandbox/template.js";
import type { BootOptions, KeptCheckout } from "../src/sandbox/types.js";
import { keptFilePath } from "../src/sandbox/utils.js";
import {
  BOOT_OPTIONS,
  fakeRemote,
  remoteCommands,
  type FakeRemote,
} from "./fakes.js";

vi.mock("e2b", async (importOriginal) => {
  const actual = await importOriginal<typeof E2b>();

  return {
    ...actual,
    Sandbox: { connect: vi.fn(), kill: vi.fn(), list: vi.fn() },
  };
});

const TEMPLATE = await templateTag();

const KEEPABLE_METADATA = { keepable: "true", workbench: TEMPLATE_NAME };

const markerPath = (file: string) => `${SANDBOX_HOME}/.workbench/${file}`;

const keptTask = () => {
  const incrementCost = vi.fn();
  const task = { id: "task-1", incrementCost } as unknown as IncomingTask;

  return { task, incrementCost };
};

const CHECKPOINT = {
  sandboxId: "sandbox-1",
  sandboxStartedAt: new Date(),
  template: TEMPLATE,
  baseSha: "base123",
  checkoutSha: "head123",
};

const FOLLOW_UP: BootOptions = {
  ...BOOT_OPTIONS,
  taskId: "task-2",
  branch: "agentjam/87654321",
  session: { id: "task-2", forkFrom: "task-1" },
};

const KEPT: KeptCheckout = {
  branch: "agentjam/12345678",
  branches: [],
  baseBranch: "main",
  rewritable: true,
  baseSha: "base123",
  checkoutSha: "head123",
  remoteSha: "pushed1",
};

const listSandboxes = (
  ...pages: { sandboxId: string; startedAt: Date }[][]
) => {
  const remaining = [...pages];

  return {
    get hasNext() {
      return remaining.length > 0;
    },
    nextItems: vi.fn(async () => remaining.shift() ?? []),
  } as unknown as ReturnType<typeof Sandbox.list>;
};

const keptRemote = (kept: KeptCheckout = KEPT) => {
  const remote = fakeRemote();

  remote.files.read.mockImplementation(async (path: string) => {
    if (path !== keptFilePath("task-1")) {
      throw new Error("No such file");
    }

    return JSON.stringify(kept);
  });

  return remote;
};

const adoptFrom = async (remote: FakeRemote, options = FOLLOW_UP) => {
  vi.mocked(Sandbox.list).mockReturnValue(
    listSandboxes([{ sandboxId: "sandbox-1", startedAt: new Date() }]),
  );

  vi.mocked(Sandbox.connect).mockResolvedValue(remote as unknown as Sandbox);

  return CodingSandbox.adopt("task-1", options);
};

beforeEach(() => {
  vi.resetAllMocks();
});

describe("CodingSandbox.keep", () => {
  it("records the checkout for a follow-up, leaves the sandbox to pause, and bills it", async () => {
    const remote = fakeRemote();
    const { task, incrementCost } = keptTask();

    vi.mocked(Sandbox.connect).mockResolvedValue(remote as unknown as Sandbox);

    const sandbox = await CodingSandbox.reconnect(
      { ...CHECKPOINT, pushedSha: "pushed1" },
      { ...BOOT_OPTIONS, branchPushed: true },
    );

    expect(await sandbox?.keep(task)).toBe(true);

    expect(remote.files.write).toHaveBeenCalledWith(
      keptFilePath("task-1"),
      JSON.stringify(KEPT),
    );

    expect(remote.files.write).toHaveBeenCalledWith([
      { path: markerPath("kept-task-1"), data: "task-1" },
    ]);

    expect(remote.setTimeout).toHaveBeenLastCalledWith(expect.any(Number));
    expect(remote.kill).not.toHaveBeenCalled();
    expect(incrementCost).toHaveBeenCalledWith(expect.any(Number));
  });

  it("records the branches a split change left in the checkout", async () => {
    const remote = fakeRemote((command) =>
      command.includes("for-each-ref")
        ? {
            stdout: "agentjam/12345678-refactor\nagentjam/12345678-feature\n",
          }
        : undefined,
    );

    vi.mocked(Sandbox.connect).mockResolvedValue(remote as unknown as Sandbox);

    const sandbox = await CodingSandbox.reconnect(CHECKPOINT, BOOT_OPTIONS);

    await sandbox?.keep(keptTask().task);

    const [, kept] = remote.files.write.mock.calls[0]!;

    expect(JSON.parse(kept as string)).toMatchObject({
      branches: ["agentjam/12345678-refactor", "agentjam/12345678-feature"],
    });
  });

  it("shuts the sandbox down, still billing it, when its checkout can't be recorded", async () => {
    const remote = fakeRemote();
    const { task, incrementCost } = keptTask();

    vi.spyOn(console, "error").mockImplementation(() => {});
    remote.files.write.mockRejectedValue(new Error("E2B is down"));
    vi.mocked(Sandbox.connect).mockResolvedValue(remote as unknown as Sandbox);

    const sandbox = await CodingSandbox.reconnect(CHECKPOINT, BOOT_OPTIONS);

    expect(await sandbox?.keep(task)).toBe(false);
    expect(remote.kill).toHaveBeenCalled();
    expect(incrementCost).toHaveBeenCalledWith(expect.any(Number));
  });
});

describe("CodingSandbox.adopt", () => {
  it("looks up only sandboxes kept on the task's chain, build, repository and network", async () => {
    const remote = keptRemote();

    await adoptFrom(remote);

    expect(Sandbox.list).toHaveBeenCalledWith(
      expect.objectContaining({
        query: {
          metadata: expect.objectContaining({
            ...KEEPABLE_METADATA,
            chain: "task-1",
            repository: "acme/widgets",
            template: TEMPLATE,
            network: expect.any(String),
          }),
        },
      }),
    );

    expect(Sandbox.connect).toHaveBeenCalledWith("sandbox-1", {
      timeoutMs: MIN_RESUMED_TIMEOUT_MS,
    });
  });

  it("claims the kept checkout and moves it onto the follow-up's new branch", async () => {
    const remote = keptRemote();

    const sandbox = await adoptFrom(remote);

    expect(sandbox?.checkpoint).toMatchObject({
      sandboxId: "sandbox-1",
      baseSha: "base123",
      checkoutSha: "head123",
    });

    expect(remote.files.rename).toHaveBeenCalledWith(
      markerPath("kept-task-1"),
      markerPath("claimed.txt"),
    );

    expect(remote.setTimeout).toHaveBeenCalledWith(SANDBOX_TIMEOUT_MS);
    expect(remote.files.remove).toHaveBeenCalledWith(OUTPUTS_DIRECTORY);
    expect(remote.files.makeDir).toHaveBeenCalledWith(OUTPUTS_DIRECTORY);

    expect(remoteCommands(remote)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("checkout --quiet -B 'agentjam/87654321'"),
        expect.stringContaining("branch --quiet -D 'agentjam/12345678'"),
      ]),
    );

    await sandbox?.push("ghu_token");

    expect(remoteCommands(remote)).toContainEqual(
      expect.stringContaining(
        "'--force-with-lease=refs/heads/agentjam/87654321:' ",
      ),
    );
  });

  it("keeps the branch and its lease when the follow-up works on the same branch", async () => {
    const remote = keptRemote();

    const sandbox = await adoptFrom(remote, {
      ...FOLLOW_UP,
      branch: KEPT.branch,
    });

    await sandbox?.push("ghu_token");

    const commands = remoteCommands(remote);

    expect(commands).not.toContainEqual(
      expect.stringContaining("checkout --quiet -B"),
    );

    expect(commands).toContainEqual(
      expect.stringContaining(
        "'--force-with-lease=refs/heads/agentjam/12345678:pushed1' ",
      ),
    );
  });

  it("passes over a checkout on a branch a person owns", async () => {
    const remote = keptRemote({
      ...KEPT,
      branch: "feature",
      rewritable: false,
    });

    expect(await adoptFrom(remote)).toBeUndefined();
    expect(remote.files.rename).not.toHaveBeenCalled();
  });

  it("passes over a checkout of another base branch", async () => {
    const remote = keptRemote({ ...KEPT, baseBranch: "develop" });

    expect(await adoptFrom(remote)).toBeUndefined();
  });

  it("passes over a split checkout, whose head is just one of its branches", async () => {
    const remote = keptRemote({
      ...KEPT,
      branches: ["agentjam/12345678-refactor", "agentjam/12345678-feature"],
    });

    expect(await adoptFrom(remote)).toBeUndefined();
    expect(remote.files.rename).not.toHaveBeenCalled();
  });

  it("passes over a checkout another follow-up already claimed", async () => {
    const remote = keptRemote();

    remote.files.rename.mockRejectedValue(new Error("No such file"));

    expect(await adoptFrom(remote)).toBeUndefined();
  });

  it("leaves alone a sandbox close to the end of its kept lifetime", async () => {
    vi.mocked(Sandbox.list).mockReturnValue(
      listSandboxes([
        {
          sandboxId: "sandbox-1",
          startedAt: new Date(Date.now() - KEPT_FOR_MS + 60_000),
        },
      ]),
    );

    expect(await CodingSandbox.adopt("task-1", FOLLOW_UP)).toBeUndefined();
    expect(Sandbox.connect).not.toHaveBeenCalled();
  });

  it("shuts the sandbox down when its checkout can't be moved", async () => {
    const remote = keptRemote();
    const run = remote.commands.run.getMockImplementation()!;

    remote.commands.run.mockImplementation(async (command, options) => {
      if (command.includes("checkout --quiet -B")) {
        throw new Error("fatal: not a git repository");
      }

      return run(command, options);
    });

    await expect(adoptFrom(remote)).rejects.toThrow(
      "fatal: not a git repository",
    );

    expect(remote.kill).toHaveBeenCalled();
  });
});

describe("SandboxServices.sweepKept", () => {
  it("shuts down only the paused sandboxes past their kept lifetime", async () => {
    const expired = new Date(Date.now() - KEPT_FOR_MS - 60_000);

    vi.mocked(Sandbox.list).mockReturnValue(
      listSandboxes(
        [{ sandboxId: "old-1", startedAt: expired }],
        [
          { sandboxId: "recent-1", startedAt: new Date() },
          { sandboxId: "old-2", startedAt: expired },
        ],
      ),
    );

    vi.mocked(Sandbox.kill).mockResolvedValue(true);

    expect(await SandboxServices.sweepKept()).toBe(2);

    expect(Sandbox.list).toHaveBeenCalledWith({
      query: { metadata: KEEPABLE_METADATA, state: ["paused"] },
    });

    expect(vi.mocked(Sandbox.kill).mock.calls).toEqual([["old-1"], ["old-2"]]);
  });
});
