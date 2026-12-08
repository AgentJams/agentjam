import { useMemoryMongo } from "@agentjam/lib-testing";
import { create, MemoryRelay, type Agent } from "@agentjam/sdk";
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
import { database } from "../src/database/models.js";
import { FOLDER_IDS, graphServer } from "./graphFakes.js";
import {
  answerStep,
  conversationText,
  lastPlanId,
  scriptedModel,
  toolCallStep,
} from "./modelFakes.js";

vi.mock("ioredis", async () => ({
  Redis: (await import("./fakes.js")).OfflineRedis,
}));

vi.mock("../src/connections/constants.js", async () => {
  const { fakeEmailConnection, OUTLOOK_CREDENTIALS } =
    await import("./fakes.js");

  return {
    emailConnection: {
      ...fakeEmailConnection,
      credentials: async () => OUTLOOK_CREDENTIALS,
    },
  };
});

vi.mock("../src/mail/commands.js", async () => {
  const graphFakes = await import("./graphFakes.js");
  const { OutlookAdapter } = await import("../src/mail/adapters/outlook.js");

  return {
    createMailAdapter: (provider: string, accessToken: string) => {
      if (provider !== "outlook") {
        throw new Error(`Expected an Outlook account, not ${provider}`);
      }

      return new OutlookAdapter(accessToken, graphFakes.graphServer.rootUrl);
    },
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

const foldersOf = () =>
  graphServer.messages.map(({ parentFolderId }) => parentFolderId);

const connectMail = async (model: MockLanguageModelV4) => {
  const mailHandle = await create({
    name: AGENT_NAME,
    network,
    ...AgentServices.profile(),
  });

  mail = await mailHandle.connect(AgentServices.connection(model));
};

useMemoryMongo(database);

beforeAll(async () => {
  await graphServer.start();
});

afterAll(async () => {
  await graphServer.stop();
});

beforeEach(async () => {
  graphServer.reset();
  network = new MemoryRelay();
  mail = undefined;
  requester = await (await create({ name: "alice", network })).connect();
});

afterEach(async () => {
  await requester.close();
  await mail?.close();
});

describe("Mail skills on an Outlook account", () => {
  it("archives a conversation and marks it read through Microsoft Graph", async () => {
    const { conversationId } = await graphServer.deliver(NEWSLETTER);

    const model = new MockLanguageModelV4({
      modelId: "gpt-6-luna",
      doStream: [
        toolCallStep(
          {
            toolName: "archiveThreads",
            input: { threadIds: [conversationId] },
          },
          {
            toolName: "markThreadsRead",
            input: { threadIds: [conversationId], read: true },
          },
        ),
        answerStep("Archived and read: This week in checkout"),
      ],
    });

    await connectMail(model);

    const task = await requester.propose(
      AGENT_NAME,
      "Archive this week's checkout newsletter and mark it read",
      { skill: MANAGE_INBOX_SKILL, input: { account: "me@example.com" } },
    );

    await task.result();

    expect(graphServer.conversation(conversationId)).toMatchObject([
      { parentFolderId: FOLDER_IDS.archive, isRead: true },
    ]);

    const prompt = JSON.stringify(model.doStreamCalls[0]?.prompt);

    expect(prompt).toContain("connected their Outlook account");
    expect(prompt).toContain("Labels are Outlook categories");
  });

  it("archives every match in one folder with a bulk plan, then undoes it", async () => {
    await graphServer.deliver(NEWSLETTER);
    await graphServer.deliver(NEWSLETTER);
    await graphServer.deliver(NEWSLETTER, { folder: "sentitems" });

    const model = scriptedModel(
      () =>
        toolCallStep({
          toolName: "previewBulkChange",
          input: {
            query: "from:news@example.com",
            folder: "inbox",
            change: { action: "archive" },
          },
        }),
      (prompt) =>
        toolCallStep({
          toolName: "applyBulkChange",
          input: { planId: lastPlanId(prompt) },
        }),
      () => answerStep("Archived 2 newsletters"),
      () => toolCallStep({ toolName: "listBulkChanges", input: {} }),
      (prompt) =>
        toolCallStep({
          toolName: "undoBulkChange",
          input: { planId: lastPlanId(prompt) },
        }),
      () => answerStep("Undone"),
    );

    await connectMail(model);

    const archive = await requester.propose(
      AGENT_NAME,
      "Archive every newsletter in my inbox",
      { skill: MANAGE_INBOX_SKILL, input: {} },
    );

    await archive.result();

    expect(conversationText(model.doStreamCalls[1]?.prompt)).toContain(
      '"matched":2',
    );

    expect(foldersOf()).toEqual([
      FOLDER_IDS.archive,
      FOLDER_IDS.archive,
      FOLDER_IDS.sentitems,
    ]);

    const undo = await requester.propose(AGENT_NAME, "Undo that", {
      skill: MANAGE_INBOX_SKILL,
      input: {},
    });

    await undo.result();

    expect(foldersOf()).toEqual([
      FOLDER_IDS.inbox,
      FOLDER_IDS.inbox,
      FOLDER_IDS.sentitems,
    ]);
  });

  it("refuses an account input that names no account", async () => {
    await connectMail(new MockLanguageModelV4({ modelId: "gpt-6-luna" }));

    await expect(
      requester.propose(AGENT_NAME, "Archive my newsletters", {
        skill: MANAGE_INBOX_SKILL,
        input: { account: "" },
      }),
    ).rejects.toThrow(/doesn't match its schema/);
  });
});
