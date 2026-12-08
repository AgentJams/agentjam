import { beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubServices } from "../src/github/services.js";
import { describeCiProgress } from "../src/github/utils.js";
import { PiServices } from "../src/pi/services.js";
import { CI_DIRECTORY, CI_FAILURES_FILE_PATH } from "../src/task/constants.js";

const octokit = vi.hoisted(() => ({
  rest: {
    actions: {
      listWorkflowRunsForRepo: vi.fn(),
      listJobsForWorkflowRun: vi.fn(),
      downloadJobLogsForWorkflowRun: vi.fn(),
    },
  },
}));

vi.mock("@octokit/rest", () => ({
  Octokit: class {
    public rest = octokit.rest;
  },
}));

vi.mock("../src/github/constants.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  CI_POLL_INTERVAL_MS: 1,
  CI_START_GRACE_MS: 0,
}));

const REPOSITORY = { owner: "acme", name: "widgets" };

const run = (overrides: object = {}) => ({
  id: 1,
  name: "CI",
  html_url: "https://github.com/acme/widgets/actions/runs/1",
  status: "completed",
  conclusion: "success",
  ...overrides,
});

const runs = (...workflowRuns: object[]) => ({
  data: { workflow_runs: workflowRuns },
});

const waitForCi = (onProgress = vi.fn()) =>
  GitHubServices.waitForCi("token", REPOSITORY, "abc123", {
    signal: new AbortController().signal,
    timeoutMs: 50,
    onProgress,
  });

beforeEach(() => {
  vi.resetAllMocks();
});

describe("GitHubServices.waitForCi", () => {
  it("polls until every run completes, then passes", async () => {
    octokit.rest.actions.listWorkflowRunsForRepo
      .mockResolvedValueOnce(
        runs(run({ status: "in_progress", conclusion: null })),
      )
      .mockResolvedValueOnce(
        runs(run(), run({ id: 2, conclusion: "skipped" })),
      );

    await expect(waitForCi()).resolves.toEqual({ status: "passed" });

    expect(
      octokit.rest.actions.listWorkflowRunsForRepo,
    ).toHaveBeenLastCalledWith(expect.objectContaining({ head_sha: "abc123" }));
  });

  it("reports failed jobs with their failed steps and whole logs", async () => {
    octokit.rest.actions.listWorkflowRunsForRepo.mockResolvedValue(
      runs(run({ conclusion: "failure" })),
    );

    octokit.rest.actions.listJobsForWorkflowRun.mockResolvedValue({
      data: {
        jobs: [
          { id: 10, name: "lint", conclusion: "success", steps: [] },
          {
            id: 11,
            name: "test",
            conclusion: "failure",
            html_url: "https://github.com/acme/widgets/actions/runs/1/job/11",
            steps: [
              { name: "Install", conclusion: "success" },
              { name: "Run tests", conclusion: "failure" },
            ],
          },
        ],
      },
    });

    const log = `FAIL src/widget.test.ts\nExpected 2, received 3\n${"later output\n".repeat(1000)}`;

    octokit.rest.actions.downloadJobLogsForWorkflowRun.mockResolvedValue({
      data: log,
    });

    await expect(waitForCi()).resolves.toEqual({
      status: "failed",
      failures: [
        {
          workflow: "CI",
          job: "test",
          steps: ["Run tests"],
          url: "https://github.com/acme/widgets/actions/runs/1/job/11",
          log,
        },
      ],
    });

    expect(
      octokit.rest.actions.downloadJobLogsForWorkflowRun,
    ).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ job_id: 11 }));
  });

  it("reports every failed job, however many there are", async () => {
    octokit.rest.actions.listWorkflowRunsForRepo.mockResolvedValue(
      runs(run({ conclusion: "failure" })),
    );

    octokit.rest.actions.listJobsForWorkflowRun.mockResolvedValue({
      data: {
        jobs: [11, 12, 13, 14, 15].map((id) => ({
          id,
          name: `test (${id})`,
          conclusion: "failure",
          steps: [],
        })),
      },
    });

    octokit.rest.actions.downloadJobLogsForWorkflowRun.mockResolvedValue({
      data: "FAIL",
    });

    const outcome = await waitForCi();

    expect(outcome).toMatchObject({
      status: "failed",
      failures: [11, 12, 13, 14, 15].map((id) => ({ job: `test (${id})` })),
    });
  });

  it("reports a run that failed before any job ran", async () => {
    octokit.rest.actions.listWorkflowRunsForRepo.mockResolvedValue(
      runs(run({ conclusion: "startup_failure" })),
    );

    octokit.rest.actions.listJobsForWorkflowRun.mockResolvedValue({
      data: { jobs: [] },
    });

    const outcome = await waitForCi();

    expect(outcome).toMatchObject({
      status: "failed",
      failures: [
        { job: "CI", log: expect.stringContaining("startup_failure") },
      ],
    });
  });

  it("reports progress while runs are unfinished, naming the workflows that already failed", async () => {
    const onProgress = vi.fn();

    octokit.rest.actions.listWorkflowRunsForRepo
      .mockResolvedValueOnce(
        runs(
          run({ name: "Lint", conclusion: "failure" }),
          run({ id: 2, status: "in_progress", conclusion: null }),
          run({ id: 3, status: "queued", conclusion: null }),
        ),
      )
      .mockResolvedValueOnce(runs(run(), run({ id: 2 }), run({ id: 3 })));

    await expect(waitForCi(onProgress)).resolves.toEqual({ status: "passed" });

    expect(onProgress).toHaveBeenCalledExactlyOnceWith({
      finished: 1,
      total: 3,
      failedWorkflows: ["Lint"],
    });
  });

  it("reports when no runs start", async () => {
    octokit.rest.actions.listWorkflowRunsForRepo.mockResolvedValue(runs());

    await expect(waitForCi()).resolves.toEqual({ status: "noRuns" });
  });

  it("gives up on runs that never finish", async () => {
    octokit.rest.actions.listWorkflowRunsForRepo.mockResolvedValue(
      runs(run({ status: "queued", conclusion: null })),
    );

    await expect(waitForCi()).resolves.toEqual({ status: "timedOut" });
  });
});

describe("describeCiProgress", () => {
  it("counts finished workflows while none failed", () => {
    expect(
      describeCiProgress(
        { finished: 2, total: 5, failedWorkflows: [] },
        "abc1234",
      ),
    ).toBe("CI on abc1234: 2 of 5 workflows done");
  });

  it("names a failed workflow while others still run", () => {
    expect(
      describeCiProgress(
        { finished: 3, total: 5, failedWorkflows: ["Agents Tests"] },
        "abc1234",
      ),
    ).toBe(
      "Agents Tests failed on abc1234; waiting for 2 other workflows to finish",
    );

    expect(
      describeCiProgress(
        { finished: 1, total: 2, failedWorkflows: ["Lint"] },
        "abc1234",
      ),
    ).toBe("Lint failed on abc1234; waiting for 1 other workflow to finish");
  });
});

describe("PiServices.ciFixPrompt", () => {
  it("names the failed jobs and points at their logs in the task directory, without quoting them", () => {
    const prompt = PiServices.ciFixPrompt([
      {
        workflow: "CI",
        job: "test",
        steps: ["Run tests"],
        url: "https://github.com/acme/widgets/actions/runs/1/job/11",
        log: "Expected 2, received 3",
      },
    ]);

    expect(prompt).toContain("in 1 job: CI / test.");
    expect(prompt).toContain(CI_FAILURES_FILE_PATH);
    expect(prompt).toContain(`${CI_DIRECTORY}/`);
    expect(prompt).not.toContain("Expected 2, received 3");
    expect(prompt).toContain("Never skip, delete or weaken tests");
  });
});
