import type * as E2b from "e2b";
import { CommandExitError, Sandbox, SandboxUnreachableError } from "e2b";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MODEL_PROVIDERS,
  REVIEW_FILE_PATH,
  REVIEWER_SYSTEM_PROMPT_PATH,
  SKILLS_DIRECTORY,
  SUPPORTED_MODELS,
  SYSTEM_PROMPT_PATH,
} from "../src/pi/constants.js";
import { PiServices } from "../src/pi/services.js";
import { piSkills } from "../src/pi/utils.js";
import {
  GATE_EXTENSION_PATH,
  OUTPUTS_DIRECTORY,
  PI_CGROUP_SETUP,
  PI_MEMORY_KILL_COUNT,
  REPO_DIRECTORY,
} from "../src/sandbox/constants.js";
import { CodingSandbox } from "../src/sandbox/services.js";
import { shellQuote } from "../src/sandbox/utils.js";
import { ACCEPTANCE_FILE_PATH, GATE_FILE_PATH } from "../src/task/constants.js";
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

const CALLBACKS = {
  signal: new AbortController().signal,
  onUpdate: () => {},
  onCostCents: () => {},
  onEvent: () => {},
};

const VERDICTS = {
  rows: [{ id: "r1", met: false, reason: "No test covers it." }],
};

const REVIEW = {
  summary: "One row is unmet.",
  comments: [{ path: "src/a.ts", line: 3, body: "Untested." }],
};

const boot = async (
  files: Record<string, unknown> = {},
  model = BOOT_OPTIONS.model,
) => {
  const remote = fakeRemote();

  remote.files.read.mockImplementation(async (path) => {
    if (!(path in files)) {
      throw new Error("No such file");
    }

    return JSON.stringify(files[path]);
  });

  vi.mocked(Sandbox.create).mockResolvedValue(remote as unknown as Sandbox);

  return {
    remote,
    sandbox: await CodingSandbox.boot({
      ...BOOT_OPTIONS,
      model,
      keepsLedger: true,
    }),
  };
};

const forkedFile = "/home/user/.agentjam/sessions/2026-01-01_plan-1.jsonl";

const failPiRuns = (
  remote: FakeRemote,
  failures: number,
  { exitCode = 137, killsMemory = true } = {},
) => {
  const answer = remote.commands.run.getMockImplementation()!;
  let piRuns = 0;

  remote.commands.run.mockImplementation(async (command, options) => {
    if (isPiRun(command) && ++piRuns <= failures) {
      throw new CommandExitError({ exitCode, stdout: "", stderr: "" });
    }

    if (command === PI_MEMORY_KILL_COUNT) {
      const kills = killsMemory ? Math.min(piRuns, failures) : 0;

      return { exitCode: 0, stdout: `${kills}\n`, stderr: "" };
    }

    if (command.startsWith("ls -t") && command.includes("_plan-1.jsonl")) {
      return { exitCode: 0, stdout: `${forkedFile}\n`, stderr: "" };
    }

    if (command.startsWith("ls -t") && command.includes("_task-1.jsonl")) {
      const forked =
        piRuns > 0
          ? "/home/user/.agentjam/sessions/2026-01-02_task-1.jsonl\n"
          : "";

      return { exitCode: 0, stdout: forked, stderr: "" };
    }

    return answer(command, options);
  });
};

beforeEach(() => {
  vi.resetAllMocks();
});

describe("CodingSandbox.code", () => {
  it("runs pi behind the gate its job and ledger call for, and returns what the gate recorded", async () => {
    const outcome = {
      finished: true,
      forced: true,
      refusals: 2,
      overridden: ["`dev check` failed"],
    };

    const { sandbox, remote } = await boot({ [GATE_FILE_PATH]: outcome });
    const run = await sandbox.code({ prompt: "Fix the bug", ...CALLBACKS });
    const commands = remoteCommands(remote);
    const pi = commands.findIndex(isPiRun);

    expect(commands[pi]).toContain(
      ` --append-system-prompt ${SYSTEM_PROMPT_PATH} `,
    );

    expect(commands[pi]).toContain(
      ` -e ${GATE_EXTENSION_PATH} --gate '${JSON.stringify(PiServices.gate("pullRequest", true, BOOT_OPTIONS.model))}' 'Fix the bug'`,
    );

    expect(commands.slice(0, pi)).toContain(`rm -f ${GATE_FILE_PATH}`);
    expect(run.gate).toEqual(outcome);
  });

  it("runs pi as root in its memory-capped cgroup, after setting that cgroup up as root", async () => {
    const { sandbox, remote } = await boot();

    await sandbox.code({ prompt: "Fix the bug", ...CALLBACKS });

    const calls = remote.commands.run.mock.calls;
    const setup = calls.findIndex(([command]) => command === PI_CGROUP_SETUP);
    const pi = calls.findIndex(([command]) => isPiRun(command));

    expect(setup).toBeGreaterThan(-1);
    expect(setup).toBeLessThan(pi);
    expect(calls[setup]?.[1]).toMatchObject({ user: "root" });

    expect(calls[pi]?.[1]).toMatchObject({
      user: "root",
      cwd: REPO_DIRECTORY,
    });
  });

  it("warns and runs pi uncapped when its cgroup can't be set up", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const { sandbox, remote } = await boot();
    const answer = remote.commands.run.getMockImplementation()!;

    remote.commands.run.mockImplementation(async (command, options) => {
      if (command === PI_CGROUP_SETUP) {
        throw new CommandExitError({
          exitCode: 1,
          stdout: "",
          stderr: "mkdir: cannot create directory: Read-only file system",
        });
      }

      return answer(command, options);
    });

    await sandbox.code({ prompt: "Fix the bug", ...CALLBACKS });

    expect(remoteCommands(remote).some(isPiRun)).toBe(true);

    expect(console.warn).toHaveBeenCalledWith(
      "Couldn't cap pi's memory in sandbox sandbox-1, so it runs uncapped:",
      expect.stringContaining("Read-only file system"),
    );
  });

  it("runs pi once more, told why, when it was killed for running out of memory", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const { sandbox, remote } = await boot();

    failPiRuns(remote, 1);
    await sandbox.code({ prompt: "Fix the bug", ...CALLBACKS });

    const [first, restarted] = remoteCommands(remote).filter(isPiRun);

    expect(first).not.toContain("Restarted after running out of memory");
    expect(restarted).toContain("Restarted after running out of memory");
    expect(restarted).toContain("Fix the bug");
    expect(restarted).toContain("--session-id task-1");

    expect(console.warn).toHaveBeenCalledWith(
      "pi ran out of memory in sandbox sandbox-1, so it runs once more",
    );
  });

  it("continues the session a killed pi forked rather than forking it again", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const remote = fakeRemote();

    vi.mocked(Sandbox.create).mockResolvedValue(remote as unknown as Sandbox);

    const sandbox = await CodingSandbox.boot({
      ...BOOT_OPTIONS,
      session: { id: "task-1", forkFrom: "plan-1" },
    });

    failPiRuns(remote, 1);

    await sandbox.code({ prompt: "Build the plan", ...CALLBACKS });

    const [first, restarted] = remoteCommands(remote).filter(isPiRun);

    expect(first).toContain(`--fork ${shellQuote(forkedFile)}`);
    expect(restarted).not.toContain("--fork");
    expect(restarted).toContain("--session-id task-1");
  });

  it("restarts pi only once, however often it runs out of memory", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const { sandbox, remote } = await boot();

    failPiRuns(remote, 2);

    const result = await sandbox.code({ prompt: "Fix the bug", ...CALLBACKS });

    expect(remoteCommands(remote).filter(isPiRun)).toHaveLength(2);
    expect(result.failure).toBeDefined();
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it("doesn't restart a pi that failed without anything running out of memory", async () => {
    const { sandbox, remote } = await boot();

    failPiRuns(remote, 1, { exitCode: 1, killsMemory: false });

    const result = await sandbox.code({ prompt: "Fix the bug", ...CALLBACKS });

    expect(remoteCommands(remote).filter(isPiRun)).toHaveLength(1);
    expect(result.failure).toBeDefined();
  });

  it("surfaces a lost connection while setting the cgroup up, so the task can reconnect", async () => {
    const { sandbox, remote } = await boot();
    const answer = remote.commands.run.getMockImplementation()!;

    remote.commands.run.mockImplementation(async (command, options) => {
      if (command === PI_CGROUP_SETUP) {
        throw new SandboxUnreachableError("The sandbox could not be reached");
      }

      return answer(command, options);
    });

    await expect(
      sandbox.code({ prompt: "Fix the bug", ...CALLBACKS }),
    ).rejects.toBeInstanceOf(SandboxUnreachableError);

    expect(remoteCommands(remote).some(isPiRun)).toBe(false);
  });

  it("returns no gate record when the gate left none it can read", async () => {
    const { sandbox } = await boot({ [GATE_FILE_PATH]: { finished: "yes" } });

    expect(
      (await sandbox.code({ prompt: "Fix the bug", ...CALLBACKS })).gate,
    ).toBeUndefined();
  });
});

describe("CodingSandbox.review", () => {
  it("runs a sessionless reviewer on the task's model with the review job's prompt and gate", async () => {
    const { sandbox, remote } = await boot({
      [ACCEPTANCE_FILE_PATH]: VERDICTS,
      [REVIEW_FILE_PATH]: REVIEW,
    });

    const judged = await sandbox.review({
      prompt: "Judge the rows",
      ...CALLBACKS,
    });

    const pi = remoteCommands(remote).find(isPiRun)!;

    const written = remote.files.write.mock.calls.flatMap(
      ([files]) => files as { path: string; data: string }[],
    );

    const systemPrompt = written.find(
      ({ path }) => path === REVIEWER_SYSTEM_PROMPT_PATH,
    );

    const skills = piSkills("review")
      .map((name) => `--skill ${SKILLS_DIRECTORY}/${name}`)
      .join(" ");

    expect(pi).toContain(
      " --no-session --no-context-files --provider anthropic --model 'claude-opus-5-5' ",
    );

    expect(pi).toContain(
      ` --append-system-prompt ${REVIEWER_SYSTEM_PROMPT_PATH} ${skills} -e ${GATE_EXTENSION_PATH} --gate '${JSON.stringify(PiServices.reviewerGate(BOOT_OPTIONS.model))}' 'Judge the rows'`,
    );

    expect(written.map(({ path }) => path)).toContain(
      `${SKILLS_DIRECTORY}/security-review/SKILL.md`,
    );

    expect(systemPrompt?.data).toContain("<Pull Request Review Task>");
    expect(systemPrompt?.data).toContain("without this conversation");
    expect(systemPrompt?.data).not.toContain(OUTPUTS_DIRECTORY);

    expect(judged).toEqual({
      summary: "",
      failure: "The model never replied",
      acceptance: VERDICTS,
      review: REVIEW,
    });
  });

  it.each(SUPPORTED_MODELS)(
    "reviews on %s when the task runs on it, as the coding run does",
    async (model) => {
      const { sandbox, remote } = await boot({}, model);

      await sandbox.code({ prompt: "Fix the bug", ...CALLBACKS });
      await sandbox.review({ prompt: "Judge the rows", ...CALLBACKS });

      const chosen = remoteCommands(remote)
        .filter(isPiRun)
        .map((command) =>
          /--provider (\S+) --model '([^']+)'/.exec(command)?.slice(1),
        );

      expect(chosen).toEqual([
        [MODEL_PROVIDERS[model], model],
        [MODEL_PROVIDERS[model], model],
      ]);
    },
  );

  it("puts the checkout back as it was and removes the reviewer's files", async () => {
    const { sandbox, remote } = await boot();

    await sandbox.review({ prompt: "Judge the rows", ...CALLBACKS });

    const commands = remoteCommands(remote);
    const pi = commands.findIndex(isPiRun);

    expect(commands.slice(0, pi)).toContain(
      `rm -f ${ACCEPTANCE_FILE_PATH} ${REVIEW_FILE_PATH}`,
    );

    expect(commands.slice(pi + 1)).toEqual([
      "git reset --quiet --hard head123",
      "git clean --quiet -fd",
      `rm -f ${ACCEPTANCE_FILE_PATH} ${REVIEW_FILE_PATH}`,
    ]);

    expect(commands.join("\n")).not.toMatch(/git (add|commit)/);
  });

  it("returns no verdicts when the reviewer wrote none it can read", async () => {
    const { sandbox } = await boot({
      [ACCEPTANCE_FILE_PATH]: { rows: [{ id: "r1", met: "yes" }] },
    });

    expect(
      await sandbox.review({ prompt: "Judge the rows", ...CALLBACKS }),
    ).toMatchObject({
      acceptance: undefined,
      review: undefined,
    });
  });

  it("runs a reviewer killed for running out of memory once more, still without a session", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const { sandbox, remote } = await boot({
      [ACCEPTANCE_FILE_PATH]: VERDICTS,
    });

    failPiRuns(remote, 1);

    const judged = await sandbox.review({
      prompt: "Judge the rows",
      ...CALLBACKS,
    });

    const [, restarted] = remoteCommands(remote).filter(isPiRun);

    expect(judged).toMatchObject({ acceptance: VERDICTS });
    expect(restarted).toContain("Restarted after running out of memory");
    expect(restarted).toContain("--no-session");
  });
});
