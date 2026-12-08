import { foldUpdates, watchUpdates } from "@agentjam/lib-testing";
import {
  create,
  MemoryRelay,
  type Agent,
  type IncomingTask,
} from "@agentjam/sdk";
import { MockLanguageModelV4 } from "ai/test";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { AGENT_NAME, MANAGE_INBOX_SKILL } from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { gmailServer } from "./fakes.js";
import { answerStep, toolCallStep } from "./modelFakes.js";

vi.mock("ioredis", async () => ({
  Redis: (await import("./fakes.js")).OfflineRedis,
}));

vi.mock("../src/connections/constants.js", async () => ({
  emailConnection: (await import("./fakes.js")).fakeEmailConnection,
}));

vi.mock("../src/mail/commands.js", async () => {
  const fakes = await import("./fakes.js");
  const { GmailAdapter } = await import("../src/mail/adapters/gmail.js");

  return {
    createMailAdapter: (_provider: string, accessToken: string) =>
      new GmailAdapter(accessToken, fakes.gmailServer.rootUrl),
  };
});

const NEWSLETTER = {
  from: "news@example.com",
  subject: "This week in checkout",
  text: "Five things we shipped.",
};

let network: MemoryRelay;
let mail: Agent | undefined;
let requester: Agent;
let chargedCents: number[];

const connectMail = async (model: MockLanguageModelV4) => {
  const mailHandle = await create({
    name: AGENT_NAME,
    network,
    ...AgentServices.profile(),
  });

  mail = await mailHandle.connect({
    ...AgentServices.connection(model),
    onTaskStarted: (task: IncomingTask) => {
      const incrementCost = task.incrementCost.bind(task);

      vi.spyOn(task, "incrementCost").mockImplementation((costCents) => {
        chargedCents.push(costCents);
        incrementCost(costCents);
      });
    },
  });
};

beforeAll(async () => {
  await gmailServer.start();
});

afterAll(async () => {
  await gmailServer.stop();
});

beforeEach(async () => {
  gmailServer.reset();
  network = new MemoryRelay();
  mail = undefined;
  chargedCents = [];
  requester = await (await create({ name: "alice", network })).connect();
});

afterEach(async () => {
  await requester.close();
  await mail?.close();
});

describe("Manage Inbox", () => {
  it("replaces the skills it merged in the profile", () => {
    const { skills = [] } = AgentServices.profile();
    const names = skills.map(({ name }) => name);

    expect(names).toContain(MANAGE_INBOX_SKILL);
    expect(names).not.toContain("Organize Threads");
    expect(names).not.toContain("Find Emails");
  });

  it("archives a thread and marks it read through the skill's tools", async () => {
    const { threadId } = await gmailServer.deliver(NEWSLETTER);

    const model = new MockLanguageModelV4({
      modelId: "gpt-6-luna",
      doStream: [
        toolCallStep(
          { toolName: "archiveThreads", input: { threadIds: [threadId] } },
          {
            toolName: "markThreadsRead",
            input: { threadIds: [threadId], read: true },
          },
        ),
        answerStep("Archived and read: This week in checkout"),
      ],
    });

    await connectMail(model);

    const task = await requester.propose(
      AGENT_NAME,
      "Archive this week's checkout newsletter and mark it read",
      { skill: MANAGE_INBOX_SKILL, input: {} },
    );

    const [artifact] = await task.result();

    expect(artifact).toMatchObject({
      type: "text",
      text: "Archived and read: This week in checkout",
    });

    expect(
      gmailServer.thread(threadId).map(({ labelIds }) => labelIds),
    ).toEqual([[]]);

    expect(chargedCents).toEqual([
      expect.closeTo(0.15, 6),
      expect.closeTo(0.15, 6),
    ]);
  });

  it("shows each tool call as one update, working until the call returns", async () => {
    const { threadId } = await gmailServer.deliver(NEWSLETTER);

    await connectMail(
      new MockLanguageModelV4({
        modelId: "gpt-6-luna",
        doStream: [
          toolCallStep(
            { toolName: "archiveThreads", input: { threadIds: [threadId] } },
            {
              toolName: "markThreadsRead",
              input: { threadIds: [threadId], read: true },
            },
          ),
          answerStep("Archived and read"),
        ],
      }),
    );

    const task = await requester.propose(
      AGENT_NAME,
      "Archive this week's checkout newsletter and mark it read",
      { skill: MANAGE_INBOX_SKILL, input: {} },
    );

    const updates = watchUpdates(task);
    await task.result();

    expect(updates).toContainEqual(
      expect.objectContaining({
        text: "Archiving threads",
        key: "call-0",
        status: "working",
      }),
    );

    expect(
      foldUpdates(updates).map(({ key, text, status }) => [key, text, status]),
    ).toEqual([
      ["call-0", "Archived threads", "completed"],
      ["call-1", "Marked threads", "completed"],
    ]);
  });

  it("marks a thread unread again", async () => {
    const { threadId } = await gmailServer.deliver(NEWSLETTER, {
      labelIds: ["INBOX"],
    });

    await connectMail(
      new MockLanguageModelV4({
        modelId: "gpt-6-luna",
        doStream: [
          toolCallStep({
            toolName: "markThreadsRead",
            input: { threadIds: [threadId], read: false },
          }),
          answerStep("Marked unread"),
        ],
      }),
    );

    const task = await requester.propose(
      AGENT_NAME,
      "Mark the checkout newsletter unread",
      { skill: MANAGE_INBOX_SKILL, input: {} },
    );

    await task.result();

    expect(
      gmailServer.thread(threadId).map(({ labelIds }) => labelIds),
    ).toEqual([["INBOX", "UNREAD"]]);
  });
});
