import { constructFakeStep } from "@agentjam/lib-testing";
import {
  TaskCanceledError,
  type AccessOptions,
  type IncomingTask,
} from "@agentjam/sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { githubOAuth } from "../src/connections/constants.js";
import { GitHubServices } from "../src/github/services.js";

const octokit = vi.hoisted(() => ({
  rest: {
    repos: { get: vi.fn() },
    apps: { listInstallationsForAuthenticatedUser: vi.fn() },
    users: { getByUsername: vi.fn() },
  },
  paginate: vi.fn(),
}));

vi.mock("@octokit/rest", () => ({
  Octokit: class {
    public rest = octokit.rest;
    public paginate = octokit.paginate;
  },
}));

const REPOSITORY = { owner: "acme", name: "widgets" };

const MAX_VERIFY_CHECKS = 3;

const httpError = (status: number) =>
  Object.assign(new Error(`HTTP ${status}`), { status });

const repositoryData = (push: boolean) => ({
  data: {
    id: 42,
    full_name: "acme/widgets",
    default_branch: "main",
    permissions: { push },
  },
});

const fakeTask = () => {
  const updates: string[] = [];
  const send = vi.fn();

  const requireAccess = vi.fn(
    async (_connection: unknown, { verify }: AccessOptions) => {
      for (let check = 0; check < MAX_VERIFY_CHECKS; check++) {
        if (await verify()) return;
      }

      throw new Error("The fake human never granted access");
    },
  );

  const task = {
    send,
    requireAccess,
    update: vi.fn(async () => {}),
    step: constructFakeStep(updates),
    signal: new AbortController().signal,
  } as unknown as IncomingTask;

  return { task, send, requireAccess, updates };
};

const hideUntilGranted = (push = true) =>
  octokit.rest.repos.get
    .mockRejectedValueOnce(httpError(404))
    .mockResolvedValue(repositoryData(push));

const stubUserOwner = (type = "User") =>
  octokit.rest.users.getByUsername.mockResolvedValue({
    data: { id: 99, login: "acme", type },
  });

beforeEach(() => {
  vi.resetAllMocks();
  octokit.paginate.mockResolvedValue([]);
});

describe("GitHubServices.waitForAccess", () => {
  it("returns a repository the app can push to without asking", async () => {
    const { task, requireAccess } = fakeTask();

    octokit.rest.repos.get.mockResolvedValue(repositoryData(true));

    await expect(
      GitHubServices.waitForAccess(task, "token", REPOSITORY, "push"),
    ).resolves.toEqual({
      id: 42,
      fullName: "acme/widgets",
      defaultBranch: "main",
    });

    expect(requireAccess).not.toHaveBeenCalled();
  });

  it("fails on a repository the requester can only read", async () => {
    const { task } = fakeTask();

    octokit.rest.repos.get.mockResolvedValue(repositoryData(false));

    await expect(
      GitHubServices.waitForAccess(task, "token", REPOSITORY, "push"),
    ).rejects.toThrow(/can't push/);
  });

  it("returns a repository the requester can only read when the task only reads", async () => {
    const { task } = fakeTask();

    octokit.rest.repos.get.mockResolvedValue(repositoryData(false));

    await expect(
      GitHubServices.waitForAccess(task, "token", REPOSITORY, "read"),
    ).resolves.toEqual({
      id: 42,
      fullName: "acme/widgets",
      defaultBranch: "main",
    });
  });

  it("requires access at the existing installation's settings instead of messaging the requester", async () => {
    const { task, send, requireAccess, updates } = fakeTask();

    hideUntilGranted();

    octokit.paginate.mockResolvedValue([
      {
        account: { login: "Acme" },
        html_url:
          "https://github.com/organizations/acme/settings/installations/7",
      },
    ]);

    await expect(
      GitHubServices.waitForAccess(task, "token", REPOSITORY, "push"),
    ).resolves.toMatchObject({ fullName: "acme/widgets" });

    expect(requireAccess).toHaveBeenCalledExactlyOnceWith(githubOAuth, {
      reason: expect.stringContaining(`Add widgets under "Repository access"`),
      url: "https://github.com/organizations/acme/settings/installations/7",
      verify: expect.any(Function),
    });

    expect(send).not.toHaveBeenCalled();
    expect(updates).toEqual(["Waiting for access to acme/widgets"]);
  });

  it("requires a new installation on an organization, noting owner approval", async () => {
    const { task, requireAccess } = fakeTask();

    hideUntilGranted();
    stubUserOwner("Organization");

    await GitHubServices.waitForAccess(task, "token", REPOSITORY, "push");

    const [, options] = requireAccess.mock.calls[0]!;

    expect(options.url).toBe(
      "https://github.com/apps/agentjam-coder/installations/new?target_id=99",
    );

    expect(options.reason).toMatch(/Install the .* GitHub App on acme/);
    expect(options.reason).toMatch(/approve/);
  });

  it("keeps a reason short enough for the network to show", async () => {
    const { task, requireAccess } = fakeTask();
    const longName = { owner: "a".repeat(39), name: "b".repeat(100) };

    octokit.rest.repos.get
      .mockRejectedValueOnce(httpError(404))
      .mockResolvedValue(repositoryData(true));

    octokit.rest.users.getByUsername.mockResolvedValue({
      data: { id: 99, login: longName.owner, type: "Organization" },
    });

    await GitHubServices.waitForAccess(task, "token", longName, "push");

    const [, options] = requireAccess.mock.calls[0]!;

    expect(options.reason.length).toBeLessThanOrEqual(500);
  });

  it("keeps waiting while the app still can't see the repository", async () => {
    const { task } = fakeTask();

    octokit.rest.repos.get
      .mockRejectedValueOnce(httpError(404))
      .mockRejectedValueOnce(httpError(404))
      .mockResolvedValue(repositoryData(true));

    stubUserOwner();

    await expect(
      GitHubServices.waitForAccess(task, "token", REPOSITORY, "push"),
    ).resolves.toMatchObject({ fullName: "acme/widgets" });

    expect(octokit.rest.repos.get).toHaveBeenCalledTimes(4);
  });

  it("fails once the granted access only lets the requester read a repository the task pushes to", async () => {
    const { task } = fakeTask();

    hideUntilGranted(false);
    stubUserOwner();

    await expect(
      GitHubServices.waitForAccess(task, "token", REPOSITORY, "push"),
    ).rejects.toThrow(/can't push/);
  });

  it("fails with the network's reason when the human never grants access", async () => {
    const { task, requireAccess } = fakeTask();

    octokit.rest.repos.get.mockRejectedValue(httpError(404));
    stubUserOwner();

    requireAccess.mockRejectedValue(
      new TaskCanceledError("Access wasn't granted in time", "action_expired"),
    );

    await expect(
      GitHubServices.waitForAccess(task, "token", REPOSITORY, "push"),
    ).rejects.toBeInstanceOf(TaskCanceledError);
  });

  it("fails when the owner doesn't exist", async () => {
    const { task, requireAccess } = fakeTask();

    octokit.rest.repos.get.mockRejectedValue(httpError(404));
    octokit.rest.users.getByUsername.mockRejectedValue(httpError(404));

    await expect(
      GitHubServices.waitForAccess(task, "token", REPOSITORY, "push"),
    ).rejects.toThrow(/No GitHub account named acme/);

    expect(requireAccess).not.toHaveBeenCalled();
  });
});
