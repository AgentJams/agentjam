import { useMemoryMongo } from "@agentjam/lib-testing";
import { create, MemoryRelay, type Agent } from "@agentjam/sdk";
import { SandboxUnreachableError } from "e2b";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_NAME,
  IMPLEMENT_CHANGE_SKILL_NAME,
} from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { TaskCheckpointModel } from "../src/checkpoints/models.js";
import { database } from "../src/database/models.js";
import { GitHubServices } from "../src/github/services.js";
import {
  PULL_REQUEST_BODY_FILE_PATH,
  PULL_REQUEST_FILE_PATH,
} from "../src/pi/constants.js";
import {
  LOST_SANDBOX_MESSAGE,
  MAX_SANDBOX_RECONNECTS,
} from "../src/sandbox/constants.js";
import { CodingSandbox } from "../src/sandbox/services.js";
import {
  fakeSandbox,
  REPOSITORY,
  textArtifact,
  USER,
  type FakeSandbox,
} from "./fakes.js";

vi.mock("../src/connections/constants.js", () => ({
  githubOAuth: {
    provider: "github-app",
    scopes: [],
    authorize: async () => undefined,
    token: async () => "gh-test-token",
    release: async () => {},
    watch: () => () => {},
  },
}));

vi.mock("../src/sandbox/constants.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  SANDBOX_RECONNECT_DELAY_MS: 0,
}));

vi.mock("../src/sandbox/services.js", () => ({
  CodingSandbox: {
    supportsModel: vi.fn(),
    boot: vi.fn(),
    reconnect: vi.fn(),
    adopt: vi.fn(),
  },
}));

vi.mock("../src/snapshots/services.js", () => ({
  RepoSnapshotServices: {
    claim: async () => undefined,
    replace: async () => {},
  },
}));

const PULL_REQUEST_URL = "https://github.com/acme/widgets/pull/12";

const PULL_REQUEST_FILE = {
  [PULL_REQUEST_FILE_PATH]: { title: "Trim coupon codes" },
  [PULL_REQUEST_BODY_FILE_PATH]: "Trims coupon codes before applying them.",
};

const DROPPED_CONNECTION =
  "[unavailable] the connection to sandbox sandbox-1 ended before the stream completed: The sandbox could not be reached and its state is unknown. Check the sandbox state with 'Sandbox.getInfo()'.";

const untilAborted = (signal: AbortSignal) =>
  new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason));
  });

let network: MemoryRelay;
let requester: Agent;
let sessions: Agent[];

const connectCoder = async () => {
  const handle = await create({
    name: AGENT_NAME,
    network,
    upsert: true,
    ...AgentServices.profile(),
  });

  const session = await handle.connect({ skills: AgentServices.skills });

  sessions.push(session);

  return session;
};

const proposeOpenPullRequest = (monitorCi: boolean) =>
  requester.propose(AGENT_NAME, "Trim coupon codes", {
    skill: IMPLEMENT_CHANGE_SKILL_NAME,
    input: { repository: "acme/widgets", monitorCi },
  });

const proposeFollowUp = async (booted?: FakeSandbox) => {
  const earlier = fakeSandbox();

  earlier.code.mockRejectedValue(new Error("pi crashed"));

  vi.mocked(CodingSandbox.boot).mockResolvedValueOnce(
    earlier as unknown as CodingSandbox,
  );

  const first = await proposeOpenPullRequest(false);

  await expect(first.result()).rejects.toThrow("pi crashed");

  vi.mocked(CodingSandbox.boot).mockReset();

  if (booted) {
    vi.mocked(CodingSandbox.boot).mockResolvedValue(
      booted as unknown as CodingSandbox,
    );
  }

  const followUp = await requester.propose(AGENT_NAME, "Try again", {
    skill: IMPLEMENT_CHANGE_SKILL_NAME,
    follows: first.id,
    subscribe: false,
    input: { repository: "acme/widgets", monitorCi: false },
  });

  await followUp.result();

  return { first, followUp };
};

useMemoryMongo(database);

beforeEach(async () => {
  vi.resetAllMocks();
  await TaskCheckpointModel.deleteMany({});

  vi.mocked(CodingSandbox.supportsModel).mockResolvedValue(true);
  vi.spyOn(GitHubServices, "waitForAccess").mockResolvedValue(REPOSITORY);
  vi.spyOn(GitHubServices, "getUser").mockResolvedValue(USER);

  vi.spyOn(GitHubServices, "createPullRequest").mockResolvedValue({
    number: 12,
    url: PULL_REQUEST_URL,
  });

  vi.spyOn(GitHubServices, "findOpenPullRequest").mockResolvedValue(undefined);

  network = new MemoryRelay();
  sessions = [];
  requester = await (await create({ name: "alice", network })).connect();
  await connectCoder();
});

afterEach(async () => {
  await requester.close();
  await Promise.all(sessions.map((session) => session.close()));
});

describe("Resuming a task in another session", () => {
  it("reconnects to the sandbox the interrupted attempt was coding in", async () => {
    const interrupted = fakeSandbox();
    const reconnected = fakeSandbox(PULL_REQUEST_FILE, { commitCount: 1 });

    interrupted.code.mockImplementation(({ signal }) => untilAborted(signal));

    vi.mocked(CodingSandbox.boot).mockResolvedValue(
      interrupted as unknown as CodingSandbox,
    );

    vi.mocked(CodingSandbox.reconnect).mockResolvedValue(
      reconnected as unknown as CodingSandbox,
    );

    const task = await proposeOpenPullRequest(false);

    await vi.waitFor(() => expect(interrupted.code).toHaveBeenCalled());
    await sessions[0]?.close();

    expect(interrupted.close).not.toHaveBeenCalled();

    expect(
      await TaskCheckpointModel.findOne({ taskId: task.id }).lean(),
    ).toMatchObject({ sandboxId: "sandbox-1", checkoutSha: "head123" });

    await connectCoder();

    const artifacts = await task.result();

    expect(CodingSandbox.boot).toHaveBeenCalledTimes(1);

    expect(CodingSandbox.reconnect).toHaveBeenCalledWith(
      expect.objectContaining({ sandboxId: "sandbox-1" }),
      expect.objectContaining({ branchPushed: false }),
    );

    expect(reconnected.checkout).not.toHaveBeenCalled();

    expect(reconnected.code).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining("Resumed task"),
      }),
    );

    expect(textArtifact(artifacts, "pull-request.md")).toContain(
      `Opened ${PULL_REQUEST_URL}`,
    );

    expect(reconnected.keep).toHaveBeenCalled();
    expect(await TaskCheckpointModel.countDocuments()).toBe(0);
  });

  it("boots from the pushed branch and goes back to CI when the sandbox is gone", async () => {
    const interrupted = fakeSandbox(PULL_REQUEST_FILE, { commitCount: 1 });
    const rebooted = fakeSandbox();

    vi.mocked(CodingSandbox.boot)
      .mockResolvedValueOnce(interrupted as unknown as CodingSandbox)
      .mockResolvedValueOnce(rebooted as unknown as CodingSandbox);

    vi.mocked(CodingSandbox.reconnect).mockResolvedValue(undefined);

    vi.spyOn(GitHubServices, "waitForCi")
      .mockImplementationOnce((_token, _repository, _sha, { signal }) =>
        untilAborted(signal),
      )
      .mockResolvedValueOnce({ status: "passed" });

    const task = await proposeOpenPullRequest(true);

    await vi.waitFor(() => expect(GitHubServices.waitForCi).toHaveBeenCalled());
    await sessions[0]?.close();
    await connectCoder();

    const artifacts = await task.result();

    expect(CodingSandbox.boot).toHaveBeenLastCalledWith(
      expect.objectContaining({ branchPushed: true }),
    );

    expect(rebooted.checkout).toHaveBeenCalledWith("gh-test-token");
    expect(rebooted.code).not.toHaveBeenCalled();
    expect(rebooted.push).not.toHaveBeenCalled();
    expect(GitHubServices.createPullRequest).toHaveBeenCalledTimes(1);

    expect(GitHubServices.waitForCi).toHaveBeenLastCalledWith(
      "gh-test-token",
      { owner: "acme", name: "widgets" },
      "abc123",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    expect(textArtifact(artifacts, "pull-request.md")).toContain(
      "## CI\n\nCI passed.",
    );
  });

  it("closes a sandbox the session left before recording, keeping the earlier checkpoint", async () => {
    const interrupted = fakeSandbox();
    const unrecorded = fakeSandbox();
    const reconnected = fakeSandbox(PULL_REQUEST_FILE, { commitCount: 1 });

    const finishCheckout = Promise.withResolvers<void>();

    unrecorded.checkpoint.sandboxId = "sandbox-2";
    interrupted.code.mockImplementation(({ signal }) => untilAborted(signal));
    unrecorded.checkout.mockReturnValue(finishCheckout.promise);

    vi.mocked(CodingSandbox.boot)
      .mockResolvedValueOnce(interrupted as unknown as CodingSandbox)
      .mockResolvedValueOnce(unrecorded as unknown as CodingSandbox);

    vi.mocked(CodingSandbox.reconnect)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(reconnected as unknown as CodingSandbox);

    const task = await proposeOpenPullRequest(false);

    await vi.waitFor(() => expect(interrupted.code).toHaveBeenCalled());
    await sessions[0]?.close();
    await connectCoder();
    await vi.waitFor(() => expect(unrecorded.checkout).toHaveBeenCalled());
    await sessions[1]?.close();
    finishCheckout.resolve();

    await vi.waitFor(() => expect(unrecorded.close).toHaveBeenCalled());

    expect(
      await TaskCheckpointModel.findOne({ taskId: task.id }).lean(),
    ).toMatchObject({ sandboxId: "sandbox-1" });

    await connectCoder();

    await expect(task.result()).resolves.toBeDefined();
    expect(interrupted.close).not.toHaveBeenCalled();
    expect(reconnected.keep).toHaveBeenCalled();
  });

  it("reconnects to the same sandbox when the connection to it drops mid-run, instead of failing", async () => {
    const dropped = fakeSandbox();
    const reconnected = fakeSandbox(PULL_REQUEST_FILE, { commitCount: 1 });

    dropped.code.mockRejectedValue(
      new SandboxUnreachableError(DROPPED_CONNECTION),
    );

    vi.mocked(CodingSandbox.boot).mockResolvedValue(
      dropped as unknown as CodingSandbox,
    );

    vi.mocked(CodingSandbox.reconnect).mockResolvedValue(
      reconnected as unknown as CodingSandbox,
    );

    const task = await proposeOpenPullRequest(false);
    const artifacts = await task.result();

    expect(CodingSandbox.boot).toHaveBeenCalledTimes(1);

    expect(CodingSandbox.reconnect).toHaveBeenCalledWith(
      expect.objectContaining({ sandboxId: "sandbox-1" }),
      expect.objectContaining({ taskId: task.id }),
    );

    expect(reconnected.checkout).not.toHaveBeenCalled();

    expect(reconnected.code).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining("Resumed task"),
      }),
    );

    expect(textArtifact(artifacts, "pull-request.md")).toContain(
      `Opened ${PULL_REQUEST_URL}`,
    );

    expect(dropped.close).not.toHaveBeenCalled();
    expect(reconnected.keep).toHaveBeenCalled();
    expect(await TaskCheckpointModel.countDocuments()).toBe(0);
  });

  it("fails without E2B's internals in its reason once the sandbox is gone, and still closes it", async () => {
    const dropped = fakeSandbox();

    dropped.code.mockRejectedValue(
      new SandboxUnreachableError(DROPPED_CONNECTION),
    );

    vi.mocked(CodingSandbox.boot).mockResolvedValue(
      dropped as unknown as CodingSandbox,
    );

    vi.mocked(CodingSandbox.reconnect).mockResolvedValue(undefined);

    const task = await proposeOpenPullRequest(false);

    const failure = await task.result().catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain(LOST_SANDBOX_MESSAGE);
    expect((failure as Error).message).not.toContain("getInfo");
    expect(CodingSandbox.reconnect).toHaveBeenCalledTimes(1);
    expect(dropped.close).toHaveBeenCalled();
  });

  it("logs why reconnecting failed before it fails the task", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const dropped = fakeSandbox();

    dropped.code.mockRejectedValue(
      new SandboxUnreachableError(DROPPED_CONNECTION),
    );

    vi.mocked(CodingSandbox.boot).mockResolvedValue(
      dropped as unknown as CodingSandbox,
    );

    vi.mocked(CodingSandbox.reconnect).mockRejectedValue(
      new Error("The health probe timed out"),
    );

    const task = await proposeOpenPullRequest(false);

    await expect(task.result()).rejects.toThrow(LOST_SANDBOX_MESSAGE);

    expect(console.warn).toHaveBeenCalledWith(
      `Reconnecting to sandbox sandbox-1 of task ${task.id} failed:`,
      "The health probe timed out",
    );

    expect(dropped.close).toHaveBeenCalled();
  });

  it("gives up after the connection drops more times than it reconnects", async () => {
    const sandboxes = [fakeSandbox(), fakeSandbox(), fakeSandbox()];

    for (const sandbox of sandboxes) {
      sandbox.code.mockRejectedValue(
        new SandboxUnreachableError(DROPPED_CONNECTION),
      );
    }

    vi.mocked(CodingSandbox.boot).mockResolvedValue(
      sandboxes[0] as unknown as CodingSandbox,
    );

    vi.mocked(CodingSandbox.reconnect)
      .mockResolvedValueOnce(sandboxes[1] as unknown as CodingSandbox)
      .mockResolvedValueOnce(sandboxes[2] as unknown as CodingSandbox);

    const task = await proposeOpenPullRequest(false);

    await expect(task.result()).rejects.toThrow(LOST_SANDBOX_MESSAGE);

    expect(CodingSandbox.reconnect).toHaveBeenCalledTimes(
      MAX_SANDBOX_RECONNECTS,
    );

    expect(sandboxes[2]?.close).toHaveBeenCalled();
  });

  it("doesn't reconnect after a failure other than a dropped connection", async () => {
    const sandbox = fakeSandbox();

    sandbox.code.mockRejectedValue(new Error("pi crashed"));

    vi.mocked(CodingSandbox.boot).mockResolvedValue(
      sandbox as unknown as CodingSandbox,
    );

    const task = await proposeOpenPullRequest(false);

    await expect(task.result()).rejects.toThrow("pi crashed");
    expect(CodingSandbox.reconnect).not.toHaveBeenCalled();

    expect(sandbox.keep).toHaveBeenCalledWith(
      expect.objectContaining({ id: task.id }),
    );

    expect(sandbox.close).not.toHaveBeenCalled();
  });

  it("keeps a one-off task's sandbox once it succeeds, after a snapshot that keeps its checkout", async () => {
    const sandbox = fakeSandbox(PULL_REQUEST_FILE, { commitCount: 1 });

    vi.mocked(CodingSandbox.boot).mockResolvedValue(
      sandbox as unknown as CodingSandbox,
    );

    const task = await proposeOpenPullRequest(false);

    await task.result();

    expect(sandbox.snapshot).toHaveBeenCalledWith({ keepsCheckout: true });
    expect(sandbox.keep).toHaveBeenCalled();
    expect(sandbox.close).not.toHaveBeenCalled();
  });

  it("keeps the sandbox for a follow-up and drops the checkpoint when the requester cancels", async () => {
    const sandbox: FakeSandbox = fakeSandbox();

    sandbox.code.mockImplementation(({ signal }) => untilAborted(signal));

    vi.mocked(CodingSandbox.boot).mockResolvedValue(
      sandbox as unknown as CodingSandbox,
    );

    const task = await proposeOpenPullRequest(false);

    await vi.waitFor(() => expect(sandbox.code).toHaveBeenCalled());
    await task.cancel("Not needed anymore");

    await vi.waitFor(() =>
      expect(sandbox.keep).toHaveBeenCalledWith(
        expect.objectContaining({ id: task.id }),
      ),
    );

    await vi.waitFor(async () =>
      expect(await TaskCheckpointModel.countDocuments()).toBe(0),
    );

    expect(sandbox.close).not.toHaveBeenCalled();
  });
});

describe("A follow-up on a task that kept its sandbox", () => {
  it("adopts that sandbox and tells pi the earlier work is still in it", async () => {
    const adopted = fakeSandbox(PULL_REQUEST_FILE, { commitCount: 1 });

    vi.mocked(CodingSandbox.adopt).mockResolvedValue(
      adopted as unknown as CodingSandbox,
    );

    const { first } = await proposeFollowUp();

    expect(CodingSandbox.adopt).toHaveBeenCalledWith(
      first.id,
      expect.objectContaining({ chain: first.id, repository: "acme/widgets" }),
    );

    expect(CodingSandbox.boot).not.toHaveBeenCalled();
    expect(adopted.checkout).not.toHaveBeenCalled();

    expect(adopted.code.mock.calls[0]?.[0].prompt).toContain(
      "this checkout is the one it worked in",
    );

    expect(adopted.keep).toHaveBeenCalled();
  });

  it("boots a sandbox of its own when there is none to adopt", async () => {
    const booted = fakeSandbox(PULL_REQUEST_FILE, { commitCount: 1 });

    vi.mocked(CodingSandbox.adopt).mockResolvedValue(undefined);

    await proposeFollowUp(booted);

    expect(booted.checkout).toHaveBeenCalled();
  });

  it("boots a sandbox of its own when adopting fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    const booted = fakeSandbox(PULL_REQUEST_FILE, { commitCount: 1 });

    vi.mocked(CodingSandbox.adopt).mockRejectedValue(new Error("E2B is down"));

    await proposeFollowUp(booted);

    expect(booted.checkout).toHaveBeenCalled();
  });
});
