import type { IncomingMessage, IncomingTask } from "@agentjam/sdk";
import type * as E2b from "e2b";
import { CommandExitError, Sandbox } from "e2b";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { QUESTION_FILE_PATH } from "../src/pi/constants.js";
import { CodingSandbox } from "../src/sandbox/services.js";
import type { SandboxFile } from "../src/sandbox/types.js";
import { shellQuote } from "../src/sandbox/utils.js";
import { MAX_STEERING_ROUNDS } from "../src/steering/constants.js";
import { SteeringServices } from "../src/steering/services.js";
import {
  CHANGES_FILE_PATH,
  DELIVERED_CHANGES_DIRECTORY,
  INCOMING_CHANGES_DIRECTORY,
  PENDING_CHANGES_DIRECTORY,
} from "../src/task/constants.js";
import {
  BOOT_OPTIONS,
  fakeRemote,
  isPiRun,
  remoteCommands,
  type FakeRemote,
} from "./fakes.js";

vi.mock("e2b", async (importOriginal) => {
  const actual = await importOriginal<typeof E2b>();

  return { ...actual, Sandbox: { create: vi.fn() } };
});

vi.mock("../src/checkpoints/commands.js");

const CALLBACKS = {
  signal: new AbortController().signal,
  onUpdate: () => {},
  onCostCents: () => {},
  onEvent: () => {},
};

const CHANGE = "Store amounts in cents";

const FINISHED = `${JSON.stringify({
  type: "message_end",
  message: {
    role: "assistant",
    content: [{ type: "text", text: "Fixed the bug." }],
    stopReason: "stop",
  },
})}\n`;

const constructSteering = () => {
  const queued: IncomingMessage[] = [];

  const task = {
    id: "task-1",
    from: "alice",
    openInbox: () => ({ take: () => queued.splice(0) }),
  } as unknown as IncomingTask;

  const steer = (id: string, text = CHANGE) =>
    queued.push({ id, text } as IncomingMessage);

  return { task, steer, steering: SteeringServices.start(task) };
};

/**
 * Boots a sandbox whose pi runs call `onPiRun`, and whose change directories list what the gate
 * left in them.
 *
 * @param onPiRun What happens while pi runs, by how many runs came before.
 * @param listed The files the gate left delivered and pending after a run.
 * @param files The sandbox's files pi's runs leave, keyed by path.
 * @return The sandbox and its remote.
 */
const boot = async (
  onPiRun: (runs: number) => Promise<void> = async () => {},
  listed: (directory: string) => string[] = () => [],
  files: Record<string, unknown> = {},
) => {
  const remote: FakeRemote = fakeRemote();
  const answer = remote.commands.run.getMockImplementation()!;
  let runs = 0;

  remote.commands.run.mockImplementation(async (command, options) => {
    if (isPiRun(command)) {
      await onPiRun(runs++);
      (options as { onStdout: (chunk: string) => void }).onStdout(FINISHED);
    }

    const directory = /^find '([^']+)' -maxdepth 1 -type f/.exec(command)?.[1];

    if (directory !== undefined) {
      const names = listed(directory).map((name) => `20\t${name}\n`);

      return { exitCode: 0, stdout: names.join(""), stderr: "" };
    }

    return answer(command, options);
  });

  remote.files.read.mockImplementation(async (path) => {
    if (!(path in files)) throw new Error("No such file");

    return JSON.stringify(files[path]);
  });

  vi.mocked(Sandbox.create).mockResolvedValue(remote as unknown as Sandbox);

  return { remote, sandbox: await CodingSandbox.boot(BOOT_OPTIONS) };
};

const piRuns = (remote: FakeRemote) => remoteCommands(remote).filter(isPiRun);

beforeEach(() => {
  vi.resetAllMocks();
});

describe("A steered pi run", () => {
  it("leaves a change that arrives while pi runs in the pending directory, written whole first", async () => {
    const { task, steer, steering } = constructSteering();

    const { sandbox, remote } = await boot(
      async () => {
        steer("m1");
        await steering.hasPending();
      },
      (directory) =>
        directory === DELIVERED_CHANGES_DIRECTORY ? ["0000.json"] : [],
    );

    await sandbox.code({ prompt: "Fix the bug", steering, ...CALLBACKS });

    const written = remote.files.write.mock.calls.flatMap(
      ([files]) => files as SandboxFile[],
    );

    expect(written).toContainEqual({
      path: `${INCOMING_CHANGES_DIRECTORY}/0000.json`,
      data: JSON.stringify({ text: CHANGE }),
    });

    expect(written).toContainEqual(
      expect.objectContaining({ path: CHANGES_FILE_PATH }),
    );

    expect(remoteCommands(remote)).toContain(
      `mv ${shellQuote(`${INCOMING_CHANGES_DIRECTORY}/0000.json`)} ${shellQuote(PENDING_CHANGES_DIRECTORY)}/`,
    );

    expect(piRuns(remote)).toHaveLength(1);
    expect(steering.changes[0]?.appliedAt).toBeInstanceOf(Date);

    await SteeringServices.end(task);
  });

  it("runs pi again in its session with a change it never read, appended to its conversation", async () => {
    const { task, steer, steering } = constructSteering();

    const { sandbox, remote } = await boot(
      async (runs) => {
        if (runs === 0) steer("m1");
      },
      (directory) =>
        directory === PENDING_CHANGES_DIRECTORY ? ["0000.json"] : [],
    );

    await sandbox.code({ prompt: "Fix the bug", steering, ...CALLBACKS });

    const [first, restarted] = piRuns(remote);

    expect(piRuns(remote)).toHaveLength(2);
    expect(first).not.toContain(CHANGE);
    expect(restarted).toContain("Changes from the requester");
    expect(restarted).toContain(CHANGE);
    expect(restarted).not.toContain("Fix the bug");
    expect(restarted).toContain("--session-id task-1");
    expect(await steering.hasPending()).toBe(false);

    await SteeringServices.end(task);
  });

  it(`runs pi again at most ${MAX_STEERING_ROUNDS} times for changes, however many keep coming`, async () => {
    const { task, steer, steering } = constructSteering();

    const { sandbox, remote } = await boot(async (runs) => {
      steer(`m${runs}`);
    });

    await sandbox.code({ prompt: "Fix the bug", steering, ...CALLBACKS });

    expect(piRuns(remote)).toHaveLength(MAX_STEERING_ROUNDS + 1);
    expect(await steering.hasPending()).toBe(true);

    await SteeringServices.end(task);
  });

  it("leaves a change pending for the host when pi stopped to ask a question, or failed", async () => {
    const asking = constructSteering();
    const failing = constructSteering();

    const { sandbox } = await boot(
      async () => {
        asking.steer("m1");
      },
      () => [],
      { [QUESTION_FILE_PATH]: { question: "Trim or reject?", context: "" } },
    );

    const { sandbox: failed, remote } = await boot(async () => {
      failing.steer("m1");

      throw new CommandExitError({ exitCode: 1, stdout: "", stderr: "" });
    });

    await sandbox.code({
      prompt: "Fix the bug",
      steering: asking.steering,
      ...CALLBACKS,
    });

    await failed.code({
      prompt: "Fix the bug",
      steering: failing.steering,
      ...CALLBACKS,
    });

    expect(await asking.steering.hasPending()).toBe(true);
    expect(await failing.steering.hasPending()).toBe(true);
    expect(piRuns(remote)).toHaveLength(1);

    await SteeringServices.end(asking.task);
    await SteeringServices.end(failing.task);
  });

  it("empties the change directories after every run, so no change is delivered twice", async () => {
    const { task, steering } = constructSteering();
    const { sandbox, remote } = await boot();

    await sandbox.code({ prompt: "Fix the bug", steering, ...CALLBACKS });

    const directories = [
      INCOMING_CHANGES_DIRECTORY,
      PENDING_CHANGES_DIRECTORY,
      DELIVERED_CHANGES_DIRECTORY,
    ].map(shellQuote);

    expect(remoteCommands(remote)).toContain(
      `mkdir -p ${directories.join(" ")}`,
    );

    expect(remoteCommands(remote)).toContain(
      `find ${directories.join(" ")} -mindepth 1 -delete 2>/dev/null || true`,
    );

    await SteeringServices.end(task);
  });
});
