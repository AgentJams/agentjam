import {
  create,
  MemoryRelay,
  type Agent,
  type IncomingMessage,
} from "@agentjam/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_NAME,
  IMPLEMENT_CHANGE_SKILL_NAME,
} from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { GitHubServices } from "../src/github/services.js";
import {
  MAX_QUESTIONS,
  PULL_REQUEST_BODY_FILE_PATH,
  PULL_REQUEST_FILE_PATH,
} from "../src/pi/constants.js";
import { CodingSandbox } from "../src/sandbox/services.js";
import { REQUEST_FILE_PATH } from "../src/task/constants.js";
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

const QUESTION = {
  question: "Should codes with inner spaces be trimmed or rejected?",
  context: "applyCoupon in src/coupons.ts compares codes as they're typed.",
};

let network: MemoryRelay;
let requester: Agent;
let agentRequester: Agent;
let coder: Agent;
let inbox: IncomingMessage[];
let sandbox: FakeSandbox;

const implementChange = async (from = requester) => {
  const task = await from.propose(AGENT_NAME, "Trim coupon codes", {
    skill: IMPLEMENT_CHANGE_SKILL_NAME,
    subscribe: false,
    input: { repository: "acme/widgets" },
  });

  return task.result();
};

const asking = (times: number) => {
  for (let asked = 0; asked < times; asked++) {
    sandbox.code.mockResolvedValueOnce({
      summary: "",
      failure: undefined,
      commitCount: 0,
      question: QUESTION,
      gate: undefined,
    });
  }
};

beforeEach(async () => {
  vi.resetAllMocks();

  sandbox = fakeSandbox(
    {
      [PULL_REQUEST_FILE_PATH]: { title: "Trim coupon codes" },
      [PULL_REQUEST_BODY_FILE_PATH]: "Trims coupon codes.",
    },
    { commitCount: 1 },
  );

  inbox = [];

  vi.mocked(CodingSandbox.supportsModel).mockResolvedValue(true);

  vi.mocked(CodingSandbox.boot).mockResolvedValue(
    sandbox as unknown as CodingSandbox,
  );

  vi.spyOn(GitHubServices, "waitForAccess").mockResolvedValue(REPOSITORY);
  vi.spyOn(GitHubServices, "getUser").mockResolvedValue(USER);

  vi.spyOn(GitHubServices, "createPullRequest").mockResolvedValue({
    number: 12,
    url: "https://github.com/acme/widgets/pull/12",
  });

  network = new MemoryRelay();

  const handle = await create({
    name: AGENT_NAME,
    network,
    ...AgentServices.profile(),
  });

  coder = await handle.connect({ skills: AgentServices.skills });

  requester = await (
    await create({ name: "alice", network })
  ).connect({
    onMessage: (message) => {
      inbox.push(message);

      return "Trim them.";
    },
  });

  agentRequester = await (
    await create({ name: "agentjam/factory", network })
  ).connect();
});

afterEach(async () => {
  await requester.close();
  await agentRequester.close();
  await coder.close();
});

describe("Questions from the coding agent", () => {
  it("relays pi's question and continues its session in the same checkout with the answer alone", async () => {
    asking(1);

    const artifacts = await implementChange();

    expect(inbox).toHaveLength(1);
    expect(inbox[0]?.text).toContain(QUESTION.question);
    expect(sandbox.code).toHaveBeenCalledTimes(2);
    expect(CodingSandbox.boot).toHaveBeenCalledTimes(1);
    expect(sandbox.keepAlive).toHaveBeenCalled();

    const prompt = sandbox.code.mock.calls[1]?.[0].prompt;

    expect(prompt).toContain("Trim them.");
    expect(prompt).not.toContain(REQUEST_FILE_PATH);
    expect(prompt).not.toContain(QUESTION.question);
    expect(prompt).not.toContain("No more questions");

    expect(textArtifact(artifacts, "pull-request.md")).toContain(
      "Opened https://github.com/acme/widgets/pull/12",
    );
  });

  it("repeats the task, what pi found and its question to a run that keeps no session", async () => {
    asking(1);
    sandbox.keepsSession = false;

    await implementChange();

    const prompt = sandbox.code.mock.calls[1]?.[0].prompt;

    expect(prompt).toContain(REQUEST_FILE_PATH);
    expect(prompt).toContain(QUESTION.context);
    expect(prompt).toContain(QUESTION.question);
    expect(prompt).toContain("Trim them.");
  });

  it("goes on with pi's own assumption when the requester is an agent that takes no messages", async () => {
    asking(1);

    const artifacts = await implementChange(agentRequester);

    expect(sandbox.code).toHaveBeenCalledTimes(2);

    expect(sandbox.code.mock.calls[1]?.[0].prompt).toContain(
      "Go on with the assumption you think is safest",
    );

    expect(textArtifact(artifacts, "pull-request.md")).toContain(
      "Opened https://github.com/acme/widgets/pull/12",
    );
  });

  it(`tells pi on its last answer that it can't ask again, and fails when it asks after ${MAX_QUESTIONS}`, async () => {
    asking(MAX_QUESTIONS + 1);

    await expect(implementChange()).rejects.toThrow(
      /asked another question after its last one/,
    );

    expect(inbox).toHaveLength(MAX_QUESTIONS);
    expect(sandbox.code).toHaveBeenCalledTimes(MAX_QUESTIONS + 1);

    expect(sandbox.code.mock.calls.at(-1)?.[0].prompt).toContain(
      "No more questions",
    );

    expect(GitHubServices.createPullRequest).not.toHaveBeenCalled();
  });
});
