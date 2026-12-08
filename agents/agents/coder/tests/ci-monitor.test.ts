import type { IncomingTask, UpdateStatus } from "@agentjam/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubServices } from "../src/github/services.js";
import type { CiOutcome, CiWatch } from "../src/github/types.js";
import { RunServices } from "../src/runs/services.js";
import type { CodingSandbox } from "../src/sandbox/services.js";
import type { CodingRunResult } from "../src/sandbox/types.js";
import { TaskServices } from "../src/task/services.js";

vi.mock("../src/checkpoints/commands.js");

vi.mock("../src/github/constants.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  CI_TIMEOUT_MS: 30 * 60_000,
  CI_MONITOR_TIMEOUT_MS: 45 * 60_000,
}));

const REPOSITORY = { owner: "acme", name: "widgets" };

const FAILURE = {
  workflow: "Agents Tests",
  job: "lint",
  steps: ["Lint"],
  url: "https://github.com/acme/widgets/actions/runs/1/job/11",
  log: "error",
};

const constructTask = () => {
  const revisions: [string, UpdateStatus][] = [];

  const step: IncomingTask["step"] = async (
    text,
    run,
    { done = text } = {},
  ) => {
    let settled = false;

    const settle =
      (status: UpdateStatus) =>
      async (revised = text) => {
        settled = true;
        revisions.push([revised, status]);
      };

    revisions.push([text, "working"]);

    const result = await run({
      key: text,
      update: async (revised) => void revisions.push([revised, "working"]),
      complete: settle("completed"),
      fail: settle("failed"),
    });

    if (!settled) revisions.push([done, "completed"]);

    return result;
  };

  const task = {
    id: "task-1",
    step,
    credentials: async () => "token",
    signal: new AbortController().signal,
  } as unknown as IncomingTask;

  return { task, revisions };
};

const constructSandbox = () =>
  ({
    keepAlive: vi.fn(async () => {}),
    push: vi.fn(async () => "def5678000"),
  }) as unknown as CodingSandbox;

const fixed = { commitCount: 1 } as CodingRunResult;

const monitorCi = (task: IncomingTask, sandbox = constructSandbox()) =>
  RunServices.monitorCi(task, sandbox, REPOSITORY, "abc1234000", "Fix it.");

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(TaskServices, "writeCiLogs").mockResolvedValue();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("RunServices.monitorCi", () => {
  it("revises each wait with CI progress only when it changes, and settles it to how CI ended, between the fix and the push", async () => {
    const { task, revisions } = constructTask();

    vi.spyOn(RunServices, "code").mockResolvedValue(fixed);

    vi.spyOn(GitHubServices, "waitForCi")
      .mockImplementationOnce(async (_token, _repository, _sha, watch) => {
        await watch.onProgress({ finished: 1, total: 3, failedWorkflows: [] });
        await watch.onProgress({ finished: 1, total: 3, failedWorkflows: [] });

        await watch.onProgress({
          finished: 2,
          total: 3,
          failedWorkflows: ["Agents Tests"],
        });

        return { status: "failed", failures: [FAILURE] };
      })
      .mockResolvedValueOnce({ status: "passed" });

    await expect(monitorCi(task)).resolves.toBe("CI passed.");

    expect(revisions).toEqual([
      ["Waiting for CI on abc1234", "working"],
      ["CI on abc1234: 1 of 3 workflows done", "working"],
      [
        "Agents Tests failed on abc1234; waiting for 1 other workflow to finish",
        "working",
      ],
      ["CI failed on abc1234", "failed"],
      ["Fixing the CI failure in Agents Tests / lint (fix 1 of 3)", "working"],
      [
        "Made fix 1 of 3 for the CI failure in Agents Tests / lint",
        "completed",
      ],
      ["Pushed CI fix 1 as def5678, waiting for CI", "working"],
      ["CI passed on def5678", "completed"],
    ]);
  });

  it("gives each wait only what remains of the total CI cap, and says when the cap ran out", async () => {
    vi.useFakeTimers();

    const { task } = constructTask();
    const timeouts: number[] = [];

    vi.spyOn(RunServices, "code").mockImplementation(async () => {
      vi.advanceTimersByTime(20 * 60_000);

      return fixed;
    });

    vi.spyOn(GitHubServices, "waitForCi").mockImplementation(
      async (_token, _repository, _sha, { timeoutMs }: CiWatch) => {
        timeouts.push(timeoutMs);

        return timeouts.length === 1
          ? ({ status: "failed", failures: [FAILURE] } satisfies CiOutcome)
          : ({ status: "timedOut" } satisfies CiOutcome);
      },
    );

    const report = await monitorCi(task);

    expect(timeouts).toEqual([30 * 60_000, 25 * 60_000]);

    expect(report).toBe(
      "CI monitoring hit its 45-minute limit while CI on def5678 was still running.",
    );
  });

  it("stops before waiting again once a fix used up the total CI cap", async () => {
    vi.useFakeTimers();

    const { task } = constructTask();

    vi.spyOn(RunServices, "code").mockImplementation(async () => {
      vi.advanceTimersByTime(45 * 60_000);

      return fixed;
    });

    vi.spyOn(GitHubServices, "waitForCi").mockResolvedValue({
      status: "failed",
      failures: [FAILURE],
    });

    await expect(monitorCi(task)).resolves.toBe(
      "CI monitoring hit its 45-minute limit before CI ran on fix 1 (def5678).",
    );

    expect(GitHubServices.waitForCi).toHaveBeenCalledOnce();
  });
});
