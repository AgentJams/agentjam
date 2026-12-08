import { sandboxCostCents } from "@agentjam/lib-costs";
import type * as E2b from "e2b";
import { Sandbox, SandboxNotFoundError } from "e2b";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { QUESTION_FILE_PATH } from "../src/pi/constants.js";
import {
  REPO_SETUP_SCRIPT,
  SANDBOX_TIMEOUT_MS,
  SETUP_HASH_PATH,
  TEMPLATE_CPU_COUNT,
  TEMPLATE_MEMORY_MB,
} from "../src/sandbox/constants.js";
import { CodingSandbox } from "../src/sandbox/services.js";
import { templateTag } from "../src/sandbox/template.js";
import type { BootOptions } from "../src/sandbox/types.js";
import { TASK_INFO_FILE_PATH } from "../src/task/constants.js";
import { fakeRemote, remoteCommands, USER, type FakeRemote } from "./fakes.js";

vi.mock("e2b", async (importOriginal) => {
  const actual = await importOriginal<typeof E2b>();

  return { ...actual, Sandbox: { connect: vi.fn(), kill: vi.fn() } };
});

const TEMPLATE = await templateTag();

const OPTIONS: BootOptions = {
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

const CHECKPOINT = {
  sandboxId: "sandbox-1",
  sandboxStartedAt: new Date(),
  template: TEMPLATE,
  baseSha: "base123",
  checkoutSha: "head123",
};

const PULL_REQUEST = {
  number: 7,
  url: "https://github.com/acme/widgets/pull/7",
  headBranch: "agentjam/12345678",
  baseBranch: "main",
};

const e2bSandbox = (git = { head: "head123" }) => ({
  sandboxId: "sandbox-1",
  commands: {
    list: vi.fn(async () => [{ pid: 7 }, { pid: 9 }]),
    kill: vi.fn(async () => true),
    run: vi.fn(async (command: string) => ({
      exitCode: 0,
      stdout: command.includes("rev-parse") ? `${git.head}\n` : "",
      stderr: "",
    })),
  },
  files: {
    write: vi.fn(async () => []),
    read: vi.fn(async (_path: string): Promise<string> => {
      throw new Error("No such file");
    }),
  },
  setTimeout: vi.fn(async () => {}),
  kill: vi.fn(async () => true),
});

const listCommands = (remote: ReturnType<typeof e2bSandbox>) =>
  remote.commands.run.mock.calls.map(([command]) => command);

const pushes = (remote: ReturnType<typeof e2bSandbox>) => {
  const commands = listCommands(remote);

  return {
    transfer: commands.filter((command) => command.includes("file:///")),
    github: commands.filter(
      (command) =>
        command.includes("push --quiet") &&
        command.includes("https://github.com/acme/widgets.git"),
    ),
  };
};

const reconnect = async (
  remote: ReturnType<typeof e2bSandbox>,
  checkpoint: Parameters<typeof CodingSandbox.reconnect>[0],
  options: BootOptions,
) => {
  vi.mocked(Sandbox.connect).mockResolvedValue(remote as unknown as Sandbox);

  const sandbox = await CodingSandbox.reconnect(checkpoint, options);

  if (sandbox === undefined) {
    throw new Error("Expected the sandbox to reconnect");
  }

  return sandbox;
};

const checkOut = async (remote: FakeRemote) => {
  vi.mocked(Sandbox.connect).mockResolvedValue(remote as unknown as Sandbox);

  const sandbox = await CodingSandbox.reconnect(CHECKPOINT, OPTIONS);

  await sandbox?.checkout("ghu_token");
};

beforeEach(() => {
  vi.resetAllMocks();
});

describe("CodingSandbox.reconnect", () => {
  it("stops what the earlier attempt left running and bills from its boot", async () => {
    const remote = e2bSandbox();

    const checkpoint = {
      sandboxId: "sandbox-1",
      sandboxStartedAt: new Date(Date.now() - 60_000),
      template: TEMPLATE,
      baseSha: "base123",
      checkoutSha: "head123",
    };

    vi.mocked(Sandbox.connect).mockResolvedValue(remote as unknown as Sandbox);

    const sandbox = await CodingSandbox.reconnect(checkpoint, OPTIONS);

    expect(Sandbox.connect).toHaveBeenCalledWith("sandbox-1", {
      timeoutMs: SANDBOX_TIMEOUT_MS,
    });

    expect(remote.commands.kill).toHaveBeenCalledWith(7);
    expect(remote.commands.kill).toHaveBeenCalledWith(9);
    expect(sandbox?.checkpoint).toEqual(checkpoint);

    const incrementCost = vi.fn();

    await sandbox?.close({ incrementCost });

    expect(incrementCost.mock.calls[0]![0]).toBeGreaterThanOrEqual(
      sandboxCostCents(60, TEMPLATE_CPU_COUNT, TEMPLATE_MEMORY_MB / 1024),
    );
  });

  it("returns undefined once the sandbox is gone", async () => {
    vi.mocked(Sandbox.connect).mockRejectedValue(
      new SandboxNotFoundError("Sandbox sandbox-1 not found"),
    );

    expect(await CodingSandbox.reconnect(CHECKPOINT, OPTIONS)).toBeUndefined();
  });

  it("kills a sandbox booted on another build of the template instead of reusing it", async () => {
    const { template: _template, ...unlabelled } = CHECKPOINT;

    vi.mocked(Sandbox.kill).mockResolvedValue(true);

    for (const checkpoint of [
      unlabelled,
      { ...CHECKPOINT, template: "0123456789ab" },
    ]) {
      expect(
        await CodingSandbox.reconnect(checkpoint, OPTIONS),
      ).toBeUndefined();
    }

    expect(Sandbox.connect).not.toHaveBeenCalled();

    expect(vi.mocked(Sandbox.kill).mock.calls).toEqual([
      ["sandbox-1"],
      ["sandbox-1"],
    ]);
  });

  it("fails on other connection errors rather than booting a second sandbox", async () => {
    vi.mocked(Sandbox.connect).mockRejectedValue(new Error("E2B is down"));

    await expect(CodingSandbox.reconnect(CHECKPOINT, OPTIONS)).rejects.toThrow(
      "E2B is down",
    );
  });
});

describe("CodingSandbox.checkout", () => {
  const SETUP_HASH = "a".repeat(64);

  const setupRemote = (recordedHash?: string) => {
    const remote = fakeRemote((command) =>
      command.includes("sha256sum") ? { stdout: `${SETUP_HASH}\n` } : undefined,
    );

    remote.files.read.mockImplementation(async (path: string) => {
      if (path !== SETUP_HASH_PATH || recordedHash === undefined) {
        throw new Error("No such file");
      }

      return `${recordedHash}\n`;
    });

    return remote;
  };

  it("runs the repository's setup script, and records it once it finishes", async () => {
    const remote = setupRemote();

    await checkOut(remote);

    expect(remoteCommands(remote)).toContainEqual(
      expect.stringContaining(`bash ${REPO_SETUP_SCRIPT} > `),
    );

    expect(remote.files.write).toHaveBeenCalledWith(
      SETUP_HASH_PATH,
      SETUP_HASH,
    );
  });

  it("skips a setup script that already ran in the sandbox or its snapshot", async () => {
    const remote = setupRemote(SETUP_HASH);

    await checkOut(remote);

    expect(remoteCommands(remote)).not.toContainEqual(
      expect.stringContaining(`bash ${REPO_SETUP_SCRIPT}`),
    );
  });

  it("goes on without recording a setup script that fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const remote = setupRemote();
    const run = remote.commands.run.getMockImplementation()!;

    remote.commands.run.mockImplementation(async (command, options) => {
      if (command.startsWith("bash ")) {
        throw new Error("The command timed out");
      }

      return run(command, options);
    });

    await checkOut(remote);

    expect(remote.files.write).not.toHaveBeenCalledWith(
      SETUP_HASH_PATH,
      expect.anything(),
    );
  });
});

describe("CodingSandbox.code", () => {
  const callbacks = {
    signal: new AbortController().signal,
    onUpdate: () => {},
    onCostCents: () => {},
    onEvent: () => {},
  };

  it("leaves the work uncommitted and removes the file when pi stops to ask a question", async () => {
    const remote = e2bSandbox();

    remote.files.read.mockImplementation(async (path: string) => {
      if (path !== QUESTION_FILE_PATH) {
        throw new Error("No such file");
      }

      return JSON.stringify({
        question: "Trim codes or reject them?",
        context: "Found applyCoupon",
      });
    });

    const sandbox = await reconnect(remote, CHECKPOINT, OPTIONS);
    const run = await sandbox.code({ prompt: "Fix coupons", ...callbacks });

    expect(run.question).toEqual({
      question: "Trim codes or reject them?",
      context: "Found applyCoupon",
    });

    expect(listCommands(remote)).toContain(`rm -f ${QUESTION_FILE_PATH}`);
    expect(listCommands(remote)).not.toContain("git add --all");
  });

  it("commits what pi left uncommitted when it finished", async () => {
    const remote = e2bSandbox();
    const sandbox = await reconnect(remote, CHECKPOINT, OPTIONS);

    const run = await sandbox.code({ prompt: "Fix coupons", ...callbacks });

    expect(run.question).toBeUndefined();
    expect(listCommands(remote)).toContain("git add --all");
  });
});

describe("CodingSandbox.push", () => {
  it("leases a new branch's first push on it not existing, and the next on the commit it pushed", async () => {
    const git = { head: "commit1" };
    const remote = e2bSandbox(git);
    const sandbox = await reconnect(remote, CHECKPOINT, OPTIONS);

    await sandbox.push("ghu_token");
    git.head = "commit2";
    await sandbox.push("ghu_token");

    const { transfer, github } = pushes(remote);

    expect(transfer).toEqual([
      expect.stringContaining("+HEAD:'refs/heads/agentjam/12345678'"),
      expect.stringContaining("+HEAD:'refs/heads/agentjam/12345678'"),
    ]);

    expect(github).toEqual([
      expect.stringContaining(
        "'--force-with-lease=refs/heads/agentjam/12345678:' ",
      ),
      expect.stringContaining(
        "'--force-with-lease=refs/heads/agentjam/12345678:commit1' ",
      ),
    ]);
  });

  it("leases a resumed branch on the commit the earlier attempt pushed", async () => {
    const remote = e2bSandbox();

    const sandbox = await reconnect(
      remote,
      { ...CHECKPOINT, pushedSha: "pushed1" },
      { ...OPTIONS, branchPushed: true },
    );

    await sandbox.push("ghu_token");

    expect(pushes(remote).github).toEqual([
      expect.stringContaining(
        "'--force-with-lease=refs/heads/agentjam/12345678:pushed1' ",
      ),
    ]);
  });

  it("leases the agent's existing pull request on the commit it checked out", async () => {
    const git = { head: "fetched1" };
    const remote = e2bSandbox(git);

    const sandbox = await reconnect(remote, CHECKPOINT, {
      ...OPTIONS,
      target: { kind: "existing", pullRequest: PULL_REQUEST },
    });

    await sandbox.checkout("ghu_token");
    git.head = "rebased1";
    await sandbox.push("ghu_token");

    expect(pushes(remote).github).toEqual([
      expect.stringContaining(
        "'--force-with-lease=refs/heads/agentjam/12345678:fetched1' ",
      ),
    ]);
  });

  it("only fast-forwards a branch that isn't the agent's", async () => {
    const remote = e2bSandbox();

    const sandbox = await reconnect(remote, CHECKPOINT, {
      ...OPTIONS,
      branch: "feature",
      target: {
        kind: "existing",
        pullRequest: { ...PULL_REQUEST, headBranch: "feature" },
      },
      rewritable: false,
    });

    await sandbox.push("ghu_token");

    const { transfer, github } = pushes(remote);

    expect(transfer).toEqual([
      expect.stringContaining(" HEAD:'refs/heads/feature'"),
    ]);

    expect(github).toEqual([
      expect.stringContaining(
        "push --quiet https://github.com/acme/widgets.git 'refs/heads/feature':'refs/heads/feature'",
      ),
    ]);

    expect(github[0]).not.toContain("--force");
  });
});

describe("CodingSandbox.pushBranch", () => {
  it("pushes a split branch by name, leasing its first push on it not existing and the next on the commit it pushed", async () => {
    const remote = e2bSandbox({ head: "commit1" });
    const sandbox = await reconnect(remote, CHECKPOINT, OPTIONS);

    await sandbox.pushBranch(
      "ghu_token",
      "agentjam/12345678-refactor",
      undefined,
    );

    await sandbox.pushBranch(
      "ghu_token",
      "agentjam/12345678-refactor",
      "commit1",
    );

    const { transfer, github } = pushes(remote);

    expect(transfer).toEqual([
      expect.stringContaining(
        "+refs/heads/agentjam/12345678-refactor:'refs/heads/agentjam/12345678-refactor'",
      ),
      expect.stringContaining(
        "+refs/heads/agentjam/12345678-refactor:'refs/heads/agentjam/12345678-refactor'",
      ),
    ]);

    expect(github).toEqual([
      expect.stringContaining(
        "'--force-with-lease=refs/heads/agentjam/12345678-refactor:' ",
      ),
      expect.stringContaining(
        "'--force-with-lease=refs/heads/agentjam/12345678-refactor:commit1' ",
      ),
    ]);
  });
});

describe("CodingSandbox.switchBranch", () => {
  it("checks out a stacked branch with its parent mirrored as its base, and names them in task.json", async () => {
    const remote = e2bSandbox({ head: "parent1" });
    const sandbox = await reconnect(remote, CHECKPOINT, OPTIONS);

    await sandbox.switchBranch(
      "agentjam/12345678-feature",
      "agentjam/12345678-refactor",
    );

    expect(listCommands(remote)).toEqual(
      expect.arrayContaining([
        "git update-ref 'refs/remotes/origin/agentjam/12345678-refactor' 'refs/heads/agentjam/12345678-refactor'",
        "git checkout --quiet 'agentjam/12345678-feature'",
      ]),
    );

    const writes = remote.files.write.mock.calls as unknown as [
      string,
      string,
    ][];

    const [, info] = writes.find(([path]) => path === TASK_INFO_FILE_PATH)!;

    expect(JSON.parse(info)).toEqual({
      job: "pullRequest",
      repository: "acme/widgets",
      branch: "agentjam/12345678-feature",
      baseBranch: "agentjam/12345678-refactor",
      baseSha: "parent1",
    });
  });

  it("leaves the task's own base branch as it was fetched", async () => {
    const remote = e2bSandbox();
    const sandbox = await reconnect(remote, CHECKPOINT, OPTIONS);

    await sandbox.switchBranch("agentjam/12345678-refactor", "main");

    expect(listCommands(remote)).not.toContainEqual(
      expect.stringContaining("update-ref"),
    );
  });
});
