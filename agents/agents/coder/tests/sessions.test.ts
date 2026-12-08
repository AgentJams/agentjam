import type * as E2b from "e2b";
import { Sandbox } from "e2b";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_KEPT_SESSIONS,
  SESSION_RETENTION_DAYS,
  SESSIONS_DIRECTORY,
} from "../src/pi/constants.js";
import type { PiSession } from "../src/pi/types.js";
import { CodingSandbox } from "../src/sandbox/services.js";
import type { CommandOutput } from "../src/sandbox/types.js";
import { MAX_SESSION_BACKUP_BYTES } from "../src/sessionBackups/constants.js";
import { BOOT_OPTIONS, fakeRemote, isPiRun, remoteCommands } from "./fakes.js";

vi.mock("e2b", async (importOriginal) => {
  const actual = await importOriginal<typeof E2b>();

  return { ...actual, Sandbox: { create: vi.fn() } };
});

const CALLBACKS = {
  signal: new AbortController().signal,
  onUpdate: () => {},
  onCostCents: () => {},
  onEvent: () => {},
};

const sessionFile = (id: string) =>
  `${SESSIONS_DIRECTORY}/2026-11-26T10-00-00-000Z_${id}.jsonl`;

const codeWith = async (
  session: PiSession | undefined,
  stored: string[],
  answer: (command: string) => Partial<CommandOutput> | undefined = () =>
    undefined,
) => {
  const remote = fakeRemote((command) => {
    const listed = stored.find((id) =>
      command.startsWith(`ls -t ${SESSIONS_DIRECTORY}/*_${id}.jsonl`),
    );

    return listed ? { stdout: `${sessionFile(listed)}\n` } : answer(command);
  });

  vi.mocked(Sandbox.create).mockResolvedValue(remote as unknown as Sandbox);

  const sandbox = await CodingSandbox.boot({ ...BOOT_OPTIONS, session });

  await sandbox.code({ prompt: "Fix the bug", ...CALLBACKS });

  return {
    sandbox,
    remote,
    pi: remoteCommands(remote).find(isPiRun)!,
  };
};

const bootForking = async (stored: string[]) => {
  const remote = fakeRemote((command) =>
    stored.some((id) =>
      command.startsWith(`ls -t ${SESSIONS_DIRECTORY}/*_${id}.jsonl`),
    )
      ? { stdout: `${sessionFile("task-1")}\n` }
      : undefined,
  );

  vi.mocked(Sandbox.create).mockResolvedValue(remote as unknown as Sandbox);

  return CodingSandbox.boot({
    ...BOOT_OPTIONS,
    session: { id: "task-2", forkFrom: "task-1" },
  });
};

const bootHolding = async (stored: string[], bytes: number) => {
  const remote = fakeRemote((command) => {
    if (command.startsWith("stat -c %s")) return { stdout: `${bytes}\n` };

    const listed = stored.find((id) =>
      command.startsWith(`ls -t ${SESSIONS_DIRECTORY}/*_${id}.jsonl`),
    );

    return listed ? { stdout: `${sessionFile(listed)}\n` } : undefined;
  });

  remote.files.read.mockResolvedValue('{"type":"session"}\n');
  vi.mocked(Sandbox.create).mockResolvedValue(remote as unknown as Sandbox);

  const sandbox = await CodingSandbox.boot({
    ...BOOT_OPTIONS,
    session: { id: "task-2", forkFrom: "task-1" },
  });

  return { sandbox, remote };
};

beforeEach(() => {
  vi.resetAllMocks();
});

describe("pi's session", () => {
  it("is named after the task, so each of its runs continues one conversation", async () => {
    const { pi, sandbox } = await codeWith(
      { id: "task-1", forkFrom: undefined },
      [],
    );

    expect(pi).toContain(
      ` --session-dir ${SESSIONS_DIRECTORY} --session-id task-1 `,
    );

    expect(pi).not.toMatch(/--no-session|--fork/);
    expect(sandbox.keepsSession).toBe(true);
  });

  it("is not kept by a job without one", async () => {
    const { pi, sandbox } = await codeWith(undefined, ["task-1"]);

    expect(pi).toContain(" --no-session ");
    expect(pi).not.toMatch(/--session-dir|--session-id|--fork/);
    expect(sandbox.keepsSession).toBe(false);
    expect(await sandbox.continuesEarlierSession()).toBe(false);
  });

  it("forks the session it continues from when the sandbox holds that session's file", async () => {
    const { pi } = await codeWith({ id: "task-2", forkFrom: "task-1" }, [
      "task-1",
    ]);

    expect(pi).toContain(
      ` --session-dir ${SESSIONS_DIRECTORY} --fork '${sessionFile("task-1")}' --session-id task-2 `,
    );
  });

  it("starts empty when the session to continue from is gone", async () => {
    const { pi, sandbox } = await codeWith(
      { id: "task-2", forkFrom: "task-1" },
      [],
    );

    expect(pi).toContain(
      ` --session-dir ${SESSIONS_DIRECTORY} --session-id task-2 `,
    );

    expect(pi).not.toContain("--fork");
    expect(await sandbox.continuesEarlierSession()).toBe(false);
  });

  it("knows before pi's first run whether the session to continue from is there to fork", async () => {
    expect(
      await (await bootForking(["task-1"])).continuesEarlierSession(),
    ).toBe(true);

    expect(await (await bootForking([])).continuesEarlierSession()).toBe(false);
  });

  it("continues its own session rather than forking again once it exists", async () => {
    const { pi } = await codeWith({ id: "task-2", forkFrom: "task-1" }, [
      "task-1",
      "task-2",
    ]);

    expect(pi).toContain(` --session-id task-2 `);
    expect(pi).not.toContain("--fork");
  });

  it("knows whether it began as a fork from its file's first line", async () => {
    const session = { id: "task-2", forkFrom: "task-1" };

    const forked = await codeWith(session, ["task-1", "task-2"], (command) =>
      command.startsWith("head -n 1") ? { stdout: "1\n" } : undefined,
    );

    const cold = await codeWith(session, ["task-2"], (command) =>
      command.startsWith("head -n 1") ? { stdout: "0\n" } : undefined,
    );

    expect(await forked.sandbox.continuesEarlierSession()).toBe(true);
    expect(await cold.sandbox.continuesEarlierSession()).toBe(false);

    expect(remoteCommands(forked.remote)).toContain(
      `head -n 1 '${sessionFile("task-2")}' | grep -c '"parentSession"' || true`,
    );
  });

  it("stays in the snapshot, pruned to the newest of the recent ones", async () => {
    const { sandbox, remote } = await codeWith(
      { id: "task-1", forkFrom: undefined },
      [],
    );

    await sandbox.snapshot({ keepsCheckout: false });

    const commands = remoteCommands(remote);

    const prune = commands.findIndex((command) =>
      command.includes(
        `find . -name '*.jsonl' -mtime +${SESSION_RETENTION_DAYS} -delete`,
      ),
    );

    expect(commands[prune]).toContain(`cd ${SESSIONS_DIRECTORY}`);
    expect(commands[prune]).toContain(`tail -n +${MAX_KEPT_SESSIONS + 1}`);

    expect(
      commands.filter((command) => command.startsWith("rm -rf")).join(" "),
    ).not.toContain(SESSIONS_DIRECTORY);

    expect(remote.createSnapshot.mock.invocationCallOrder[0]).toBeGreaterThan(
      remote.commands.run.mock.invocationCallOrder[prune]!,
    );
  });
});

describe("pi's session backup", () => {
  it("is the task's own session file, by name and contents", async () => {
    const { sandbox, remote } = await bootHolding(["task-2"], 1_000);

    expect(await sandbox.sessionBackup()).toEqual({
      name: "2026-11-26T10-00-00-000Z_task-2.jsonl",
      text: '{"type":"session"}\n',
    });

    expect(remote.files.read).toHaveBeenCalledWith(sessionFile("task-2"));
  });

  it("is skipped when the task has no session file or one too long to store", async () => {
    const missing = await bootHolding([], 1_000);
    const long = await bootHolding(["task-2"], MAX_SESSION_BACKUP_BYTES + 1);

    expect(await missing.sandbox.sessionBackup()).toBeUndefined();
    expect(await long.sandbox.sessionBackup()).toBeUndefined();
    expect(long.remote.files.read).not.toHaveBeenCalled();
  });

  it("is written back beside the other sessions, where the fork finds it", async () => {
    const { sandbox, remote } = await bootHolding([], 1_000);

    expect(await sandbox.holdsSession("task-1")).toBe(false);

    await sandbox.restoreSession({
      name: "2026-11-26T10-00-00-000Z_task-1.jsonl",
      text: '{"type":"session"}\n',
    });

    expect(remote.files.write).toHaveBeenCalledWith([
      { path: sessionFile("task-1"), data: '{"type":"session"}\n' },
    ]);
  });
});
