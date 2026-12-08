import { beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubServices } from "../src/github/services.js";

const octokit = vi.hoisted(() => ({
  paginate: vi.fn(),
  rest: {
    actions: {
      listWorkflowRunsForRepo: vi.fn(),
      listJobsForWorkflowRun: vi.fn(),
      downloadJobLogsForWorkflowRun: vi.fn(),
    },
    issues: { get: vi.fn(), listEvents: vi.fn() },
    repos: { getBranch: vi.fn(), getCollaboratorPermissionLevel: vi.fn() },
  },
}));

vi.mock("@octokit/rest", () => ({
  Octokit: class {
    public rest = octokit.rest;
    public paginate = octokit.paginate;
  },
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

const httpError = (status: number) =>
  Object.assign(new Error(`HTTP ${status}`), { status });

const issueResponse = (overrides: object = {}) => ({
  data: {
    number: 7,
    title: "Trim coupon codes",
    body: "Codes with spaces fail.",
    html_url: "https://github.com/acme/widgets/issues/7",
    state: "open",
    labels: [{ name: "agent" }, "bug", { name: null }],
    ...overrides,
  },
});

const permissionResponse = (level: string) => ({
  data: { permission: level },
});

const readStatus = () =>
  GitHubServices.readCiStatus("token", REPOSITORY, "abc123", "main");

const readFailures = () =>
  GitHubServices.readCiFailures("token", REPOSITORY, "abc123", "main");

beforeEach(() => {
  vi.resetAllMocks();
});

describe("GitHubServices.readCiStatus", () => {
  it("asks only for the branch's own runs on the commit", async () => {
    octokit.rest.actions.listWorkflowRunsForRepo.mockResolvedValue(runs(run()));

    await readStatus();

    expect(
      octokit.rest.actions.listWorkflowRunsForRepo,
    ).toHaveBeenCalledExactlyOnceWith({
      owner: "acme",
      repo: "widgets",
      head_sha: "abc123",
      branch: "main",
      per_page: 100,
    });
  });

  it("is failed only once every run finished and one didn't pass", async () => {
    octokit.rest.actions.listWorkflowRunsForRepo.mockResolvedValue(
      runs(run(), run({ id: 2, conclusion: "failure" })),
    );

    await expect(readStatus()).resolves.toBe("failed");
  });

  it("is running while a run is unfinished, even beside one that already failed", async () => {
    octokit.rest.actions.listWorkflowRunsForRepo.mockResolvedValue(
      runs(
        run({ conclusion: "failure" }),
        run({ id: 2, status: "in_progress", conclusion: null }),
      ),
    );

    await expect(readStatus()).resolves.toBe("running");
  });

  it("is passed when every run passed or was skipped, and noRuns without any", async () => {
    octokit.rest.actions.listWorkflowRunsForRepo.mockResolvedValueOnce(
      runs(run(), run({ id: 2, conclusion: "skipped" })),
    );

    await expect(readStatus()).resolves.toBe("passed");

    octokit.rest.actions.listWorkflowRunsForRepo.mockResolvedValueOnce(runs());

    await expect(readStatus()).resolves.toBe("noRuns");
  });
});

describe("GitHubServices.readCiFailures", () => {
  it("reads the failed jobs of a finished commit with their whole logs", async () => {
    octokit.rest.actions.listWorkflowRunsForRepo.mockResolvedValue(
      runs(run({ conclusion: "failure" })),
    );

    octokit.rest.actions.listJobsForWorkflowRun.mockResolvedValue({
      data: {
        jobs: [
          {
            id: 11,
            name: "test",
            conclusion: "failure",
            html_url: "https://github.com/acme/widgets/actions/runs/1/job/11",
            steps: [{ name: "Run tests", conclusion: "failure" }],
          },
        ],
      },
    });

    octokit.rest.actions.downloadJobLogsForWorkflowRun.mockResolvedValue({
      data: "FAIL coupons.test.ts",
    });

    await expect(readFailures()).resolves.toEqual([
      {
        workflow: "CI",
        job: "test",
        steps: ["Run tests"],
        url: "https://github.com/acme/widgets/actions/runs/1/job/11",
        log: "FAIL coupons.test.ts",
      },
    ]);
  });

  it("finds none while the commit's runs are unfinished, or once they passed", async () => {
    octokit.rest.actions.listWorkflowRunsForRepo.mockResolvedValueOnce(
      runs(
        run({ conclusion: "failure" }),
        run({ id: 2, status: "queued", conclusion: null }),
      ),
    );

    await expect(readFailures()).resolves.toEqual([]);

    octokit.rest.actions.listWorkflowRunsForRepo.mockResolvedValueOnce(
      runs(run()),
    );

    await expect(readFailures()).resolves.toEqual([]);
    expect(octokit.rest.actions.listJobsForWorkflowRun).not.toHaveBeenCalled();
  });
});

describe("GitHubServices.getBranchHead", () => {
  it("reads the branch's newest commit", async () => {
    octokit.rest.repos.getBranch.mockResolvedValue({
      data: { commit: { sha: "abc123" } },
    });

    await expect(
      GitHubServices.getBranchHead("token", REPOSITORY, "main"),
    ).resolves.toBe("abc123");

    expect(octokit.rest.repos.getBranch).toHaveBeenCalledWith({
      owner: "acme",
      repo: "widgets",
      branch: "main",
    });
  });
});

describe("GitHubServices.getIssue", () => {
  it("reads the issue's text, state and label names", async () => {
    octokit.rest.issues.get.mockResolvedValue(issueResponse());

    await expect(
      GitHubServices.getIssue("token", REPOSITORY, 7),
    ).resolves.toEqual({
      number: 7,
      title: "Trim coupon codes",
      body: "Codes with spaces fail.",
      url: "https://github.com/acme/widgets/issues/7",
      open: true,
      labels: ["agent", "bug"],
    });
  });

  it("reads a closed issue without a description as closed and empty", async () => {
    octokit.rest.issues.get.mockResolvedValue(
      issueResponse({ state: "closed", body: null }),
    );

    await expect(
      GitHubServices.getIssue("token", REPOSITORY, 7),
    ).resolves.toMatchObject({ open: false, body: "" });
  });

  it("finds no issue behind a pull request's number, or one the account can't see", async () => {
    octokit.rest.issues.get.mockResolvedValueOnce(
      issueResponse({ pull_request: { url: "..." } }),
    );

    await expect(
      GitHubServices.getIssue("token", REPOSITORY, 7),
    ).resolves.toBeUndefined();

    octokit.rest.issues.get.mockRejectedValueOnce(httpError(404));

    await expect(
      GitHubServices.getIssue("token", REPOSITORY, 7),
    ).resolves.toBeUndefined();

    octokit.rest.issues.get.mockRejectedValueOnce(httpError(500));

    await expect(
      GitHubServices.getIssue("token", REPOSITORY, 7),
    ).rejects.toThrow("HTTP 500");
  });
});

describe("GitHubServices.canPush", () => {
  it("holds for write and admin permission only", async () => {
    for (const [level, pushes] of [
      ["admin", true],
      ["write", true],
      ["read", false],
      ["none", false],
    ] as const) {
      octokit.rest.repos.getCollaboratorPermissionLevel.mockResolvedValueOnce(
        permissionResponse(level),
      );

      await expect(
        GitHubServices.canPush("token", REPOSITORY, "someone"),
      ).resolves.toBe(pushes);
    }

    expect(
      octokit.rest.repos.getCollaboratorPermissionLevel,
    ).toHaveBeenCalledWith({
      owner: "acme",
      repo: "widgets",
      username: "someone",
    });
  });

  it("doesn't hold for an account GitHub doesn't know there, or whose permission can't be read", async () => {
    octokit.rest.repos.getCollaboratorPermissionLevel.mockRejectedValueOnce(
      httpError(404),
    );

    await expect(
      GitHubServices.canPush("token", REPOSITORY, "ghost"),
    ).resolves.toBe(false);

    octokit.rest.repos.getCollaboratorPermissionLevel.mockRejectedValueOnce(
      httpError(403),
    );

    await expect(
      GitHubServices.canPush("token", REPOSITORY, "ghost"),
    ).resolves.toBe(false);

    octokit.rest.repos.getCollaboratorPermissionLevel.mockRejectedValueOnce(
      httpError(502),
    );

    await expect(
      GitHubServices.canPush("token", REPOSITORY, "ghost"),
    ).rejects.toThrow("HTTP 502");
  });
});
