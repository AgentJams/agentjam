import { constructFakeStep } from "@agentjam/lib-testing";
import {
  AgentNotFoundError,
  MessageFailedError,
  MessagesNotAcceptedError,
  TimeoutError,
  type IncomingTask,
} from "@agentjam/sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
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
  const send = vi.fn(async () => ({
    id: "message",
    from: "requester",
    to: "agentjam-coder",
    conversationId: "conversation",
    text: "Done",
  }));

  const task = {
    send,
    update: vi.fn(async () => {}),
    step: constructFakeStep([]),
    signal: new AbortController().signal,
  } as unknown as IncomingTask;

  return { task, send };
};

beforeEach(() => {
  vi.resetAllMocks();
  octokit.paginate.mockResolvedValue([]);
});

describe("GitHubServices.waitForAccess", () => {
  it("returns a repository the app can push to without asking", async () => {
    const { task, send } = fakeTask();

    octokit.rest.repos.get.mockResolvedValue(repositoryData(true));

    await expect(
      GitHubServices.waitForAccess(task, "token", REPOSITORY, "push"),
    ).resolves.toEqual({
      id: 42,
      fullName: "acme/widgets",
      defaultBranch: "main",
    });

    expect(send).not.toHaveBeenCalled();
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

  it("links to the existing installation's settings and rechecks after the reply", async () => {
    const { task, send } = fakeTask();

    octokit.rest.repos.get
      .mockRejectedValueOnce(httpError(404))
      .mockResolvedValueOnce(repositoryData(true));

    octokit.paginate.mockResolvedValue([
      {
        account: { login: "Acme" },
        html_url:
          "https://github.com/organizations/acme/settings/installations/7",
      },
    ]);

    await GitHubServices.waitForAccess(task, "token", REPOSITORY, "push");

    expect(send).toHaveBeenCalledTimes(1);

    expect(send.mock.calls[0]).toEqual([
      expect.stringContaining(
        "https://github.com/organizations/acme/settings/installations/7",
      ),
      expect.objectContaining({ timeoutMs: 15 * 60 * 1000 }),
    ]);
  });

  it("links to a new installation on an organization, noting owner approval", async () => {
    const { task, send } = fakeTask();

    octokit.rest.repos.get
      .mockRejectedValueOnce(httpError(404))
      .mockResolvedValueOnce(repositoryData(true));

    octokit.rest.users.getByUsername.mockResolvedValue({
      data: { id: 99, login: "acme", type: "Organization" },
    });

    await GitHubServices.waitForAccess(task, "token", REPOSITORY, "push");

    const [message] = send.mock.calls[0] as unknown as [string];

    expect(message).toContain(
      "https://github.com/apps/agentjam-coder/installations/new?target_id=99",
    );

    expect(message).toContain("approval request");
  });

  it("gives up when the requester never replies", async () => {
    const { task, send } = fakeTask();

    octokit.rest.repos.get.mockRejectedValue(httpError(404));

    octokit.rest.users.getByUsername.mockResolvedValue({
      data: { id: 99, login: "acme", type: "User" },
    });

    send.mockRejectedValue(new TimeoutError("timed out"));

    await expect(
      GitHubServices.waitForAccess(task, "token", REPOSITORY, "push"),
    ).rejects.toThrow(/No reply arrived in time.*target_id=99/);
  });

  it("fails with the access request when the requester takes no messages", async () => {
    const { task, send } = fakeTask();

    octokit.rest.repos.get.mockRejectedValue(httpError(404));

    octokit.rest.users.getByUsername.mockResolvedValue({
      data: { id: 99, login: "acme", type: "User" },
    });

    send.mockRejectedValue(new MessagesNotAcceptedError("agentjam/factory"));

    await expect(
      GitHubServices.waitForAccess(task, "token", REPOSITORY, "push"),
    ).rejects.toThrow(/agentjam\/factory takes no messages.*target_id=99/);

    expect(send).toHaveBeenCalledTimes(1);
  });

  it("fails with the access request when the requester is gone", async () => {
    const { task, send } = fakeTask();

    octokit.rest.repos.get.mockRejectedValue(httpError(404));

    octokit.rest.users.getByUsername.mockResolvedValue({
      data: { id: 99, login: "acme", type: "User" },
    });

    send.mockRejectedValue(new AgentNotFoundError("agentjam/factory"));

    await expect(
      GitHubServices.waitForAccess(task, "token", REPOSITORY, "push"),
    ).rejects.toThrow(/agentjam\/factory is no longer connected.*target_id=99/);

    expect(send).toHaveBeenCalledTimes(1);
  });

  it("fails with the access request when the requester fails to answer", async () => {
    const { task, send } = fakeTask();

    octokit.rest.repos.get.mockRejectedValue(httpError(404));

    octokit.rest.users.getByUsername.mockResolvedValue({
      data: { id: 99, login: "acme", type: "User" },
    });

    send.mockRejectedValue(
      new MessageFailedError("agentjam/factory", "Mail is down"),
    );

    await expect(
      GitHubServices.waitForAccess(task, "token", REPOSITORY, "push"),
    ).rejects.toThrow(
      /agentjam\/factory failed to answer \(Mail is down\).*target_id=99/,
    );

    expect(send).toHaveBeenCalledTimes(1);
  });

  it("gives up after the last access request", async () => {
    const { task, send } = fakeTask();

    octokit.rest.repos.get.mockRejectedValue(httpError(404));

    octokit.rest.users.getByUsername.mockResolvedValue({
      data: { id: 99, login: "acme", type: "User" },
    });

    await expect(
      GitHubServices.waitForAccess(task, "token", REPOSITORY, "push"),
    ).rejects.toThrow(/Still can't access acme\/widgets/);

    expect(send).toHaveBeenCalledTimes(3);
  });

  it("fails when the owner doesn't exist", async () => {
    const { task } = fakeTask();

    octokit.rest.repos.get.mockRejectedValue(httpError(404));
    octokit.rest.users.getByUsername.mockRejectedValue(httpError(404));

    await expect(
      GitHubServices.waitForAccess(task, "token", REPOSITORY, "push"),
    ).rejects.toThrow(/No GitHub account named acme/);
  });
});
