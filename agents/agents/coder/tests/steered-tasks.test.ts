import {
  create,
  MemoryRelay,
  type Agent,
  type IncomingMessage,
  type IncomingTask,
  type OutgoingTask,
} from "@agentjam/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_NAME,
  IMPLEMENT_CHANGE_SKILL_NAME,
  INVESTIGATE_SKILL_NAME,
} from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { GitHubServices } from "../src/github/services.js";
import {
  INVESTIGATION_FILE_PATH,
  PULL_REQUEST_BODY_FILE_PATH,
  PULL_REQUEST_FILE_PATH,
} from "../src/pi/constants.js";
import { RunServices } from "../src/runs/services.js";
import type { CodingSandbox } from "../src/sandbox/services.js";
import { CodingSandbox as MockedSandbox } from "../src/sandbox/services.js";
import type { CodingRunResult } from "../src/sandbox/types.js";
import { Steering, SteeringServices } from "../src/steering/services.js";
import { CHANGES_FILE_PATH } from "../src/task/constants.js";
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

vi.mock("../src/checkpoints/commands.js");

vi.mock("../src/conversations/commands.js");

vi.mock("../src/credentials/commands.js");

vi.mock("../src/reviews/commands.js");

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

const CHANGE = "Store amounts in cents";

const APPLIED = `- Applied: ${CHANGE}`;

const CODED: CodingRunResult = {
  summary: "Trimmed coupon codes.",
  failure: undefined,
  commitCount: 1,
  question: undefined,
  gate: undefined,
};

let network: MemoryRelay;
let requester: Agent;
let coder: Agent;
let sandbox: FakeSandbox;
let answerQuestion: (message: IncomingMessage) => Promise<string>;

const proposeChange = (input: object = {}) =>
  requester.propose(AGENT_NAME, "Trim coupon codes", {
    skill: IMPLEMENT_CHANGE_SKILL_NAME,
    subscribe: false,
    input: { repository: "acme/widgets", ...input },
  });

const steer = (task: OutgoingTask, text = CHANGE) =>
  task.send(text, { steer: true });

const promptOf = (call: number) => sandbox.code.mock.calls[call]?.[0].prompt;

beforeEach(async () => {
  vi.resetAllMocks();

  sandbox = fakeSandbox(
    {
      [PULL_REQUEST_FILE_PATH]: { title: "Trim coupon codes" },
      [PULL_REQUEST_BODY_FILE_PATH]: "Trims coupon codes.",
      [INVESTIGATION_FILE_PATH]: {
        realBug: true,
        rootCause: "applyCoupon trims a code that may be undefined.",
        confidence: "high",
        suggestedFix: "Return early when the coupon code is missing.",
        files: ["src/checkout/coupon.ts"],
      },
    },
    { commitCount: 1 },
  );

  vi.mocked(MockedSandbox.supportsModel).mockResolvedValue(true);

  vi.mocked(MockedSandbox.boot).mockResolvedValue(
    sandbox as unknown as CodingSandbox,
  );

  vi.spyOn(GitHubServices, "waitForAccess").mockResolvedValue(REPOSITORY);
  vi.spyOn(GitHubServices, "getUser").mockResolvedValue(USER);

  vi.spyOn(GitHubServices, "createPullRequest").mockResolvedValue({
    number: 12,
    url: "https://github.com/acme/widgets/pull/12",
  });

  answerQuestion = async () => "Trim them.";
  network = new MemoryRelay();

  const handle = await create({
    name: AGENT_NAME,
    network,
    ...AgentServices.profile(),
  });

  coder = await handle.connect(AgentServices.connection());

  requester = await (
    await create({ name: "alice", network })
  ).connect({ onMessage: (message) => answerQuestion(message) });
});

afterEach(async () => {
  await requester.close();
  await coder.close();
});

describe("A task the requester steers", () => {
  it("passes every pi run the task's steering, so a change reaches pi at its next turn's end", async () => {
    const task = await proposeChange();

    await task.result();

    expect(sandbox.code).toHaveBeenCalledWith(
      expect.objectContaining({ steering: expect.any(Steering) }),
    );
  });

  it("applies a change pi never read before the push, in the same session, and lists it in the report", async () => {
    const running = Promise.withResolvers<void>();
    const steered = Promise.withResolvers<void>();

    sandbox.code.mockImplementationOnce(async () => {
      running.resolve();
      await steered.promise;

      return CODED;
    });

    const task = await proposeChange();

    await running.promise;
    const reply = await steer(task);
    steered.resolve();

    const artifacts = await task.result();

    expect(reply.text).toContain("Passed your message to the running task");
    expect(sandbox.code).toHaveBeenCalledTimes(2);
    expect(promptOf(1)).toContain(CHANGE);
    expect(promptOf(1)).toContain("Changes from the requester");
    expect(promptOf(1)).not.toContain("Continued task");

    expect(sandbox.push.mock.invocationCallOrder[0]).toBeGreaterThan(
      sandbox.code.mock.invocationCallOrder[1]!,
    );

    expect(sandbox.push).toHaveBeenCalledTimes(1);
    expect(textArtifact(artifacts, "pull-request.md")).toContain(APPLIED);
  });

  it("repeats the task before the change to a run that keeps no session", async () => {
    const running = Promise.withResolvers<void>();
    const steered = Promise.withResolvers<void>();

    sandbox.keepsSession = false;

    sandbox.code.mockImplementationOnce(async () => {
      running.resolve();
      await steered.promise;

      return CODED;
    });

    const task = await proposeChange();

    await running.promise;
    await steer(task);
    steered.resolve();
    await task.result();

    expect(promptOf(1)).toContain("Continued task");
    expect(promptOf(1)).toContain(CHANGE);
  });

  it("adds a change sent while pi waited on its question to the answer, without a run of its own", async () => {
    const proposed = Promise.withResolvers<OutgoingTask>();

    sandbox.code.mockResolvedValueOnce({
      ...CODED,
      commitCount: 0,
      question: { question: "Trim or reject?", context: "" },
    });

    answerQuestion = async () => {
      await steer(await proposed.promise);

      return "Trim them.";
    };

    const task = await proposeChange();

    proposed.resolve(task);
    await task.result();

    expect(sandbox.code).toHaveBeenCalledTimes(2);
    expect(promptOf(1)).toContain("Trim them.");
    expect(promptOf(1)).toContain(CHANGE);
  });

  it("pushes a change sent while CI ran to the same pull request, then reports it", async () => {
    const proposed = Promise.withResolvers<OutgoingTask>();

    vi.spyOn(GitHubServices, "waitForCi").mockImplementationOnce(async () => {
      await steer(await proposed.promise);

      return { status: "passed" };
    });

    const task = await proposeChange({ monitorCi: true });

    proposed.resolve(task);

    const reported = textArtifact(await task.result(), "pull-request.md");

    expect(GitHubServices.createPullRequest).toHaveBeenCalledTimes(1);
    expect(sandbox.push).toHaveBeenCalledTimes(2);
    expect(promptOf(1)).toContain(CHANGE);
    expect(reported).toContain("CI passed.");
    expect(reported).toContain(APPLIED);
  });
});

describe("A steered investigation", () => {
  it("applies a change pi never read before the investigation is read out", async () => {
    const running = Promise.withResolvers<void>();
    const steered = Promise.withResolvers<void>();

    sandbox.code.mockImplementationOnce(async () => {
      running.resolve();
      await steered.promise;

      return { ...CODED, summary: "Found the cause." };
    });

    const task = await requester.propose(
      AGENT_NAME,
      "Why does checkout crash?",
      {
        skill: INVESTIGATE_SKILL_NAME,
        input: { repository: "acme/widgets" },
      },
    );

    await running.promise;
    await steer(task, "Look at refunds too");
    steered.resolve();

    const report = textArtifact(await task.result(), "investigation.md");

    expect(sandbox.code).toHaveBeenCalledTimes(2);
    expect(promptOf(1)).toContain("Look at refunds too");

    expect(sandbox.readJsonFile.mock.invocationCallOrder[0]).toBeGreaterThan(
      sandbox.code.mock.invocationCallOrder[1]!,
    );

    expect(report).toContain("Found the cause.");
  });
});

describe("A resumed task's steering", () => {
  it("opens pi's first run with the changes an earlier attempt received but never applied", async () => {
    const task = {
      id: "task-1",
      from: "alice",
      signal: new AbortController().signal,
      openInbox: () => ({ take: () => [] }),
      update: vi.fn(async () => {}),
      incrementCost: vi.fn(),
    } as unknown as IncomingTask;

    const steering = SteeringServices.start(task, [
      {
        id: "m1",
        text: "Use dollars",
        receivedAt: new Date(0),
        appliedAt: new Date(1),
      },
      { id: "m2", text: CHANGE, receivedAt: new Date(2) },
    ]);

    await RunServices.code(
      task,
      sandbox as unknown as CodingSandbox,
      "Trim coupon codes.",
    );

    await SteeringServices.end(task);

    expect(promptOf(0)).toContain("Trim coupon codes.");
    expect(promptOf(0)).toContain(CHANGE);
    expect(promptOf(0)).not.toContain("Use dollars");
    expect(promptOf(0)).toContain(CHANGES_FILE_PATH);
    expect(steering.changes.every(({ appliedAt }) => appliedAt)).toBe(true);
  });
});
