import { testSkillFiles, useMemoryMongo } from "@agentjam/lib-testing";
import { create, MemoryRelay, type Agent } from "@agentjam/sdk";
import { MockLanguageModelV4 } from "ai/test";
import { readFile } from "node:fs/promises";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  AGENT_NAME,
  AUTO_DRAFT_REPLIES_SKILL,
  MANAGE_INBOX_SKILL,
} from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { AutoDraftServices } from "../src/autoDraft/services.js";
import { database } from "../src/database/models.js";
import { GUIDES_DIR } from "../src/guides/constants.js";
import { GuideServices } from "../src/guides/services.js";
import { gmailServer } from "./fakes.js";
import {
  answerStep,
  conversationText,
  scriptedModel,
  textResult,
  toolCallStep,
} from "./modelFakes.js";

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

const toolOptions = { toolCallId: "read", messages: [], context: {} };

const QUERIES_ONLY = { queries: true, drafts: false };

const NO_NEEDS = { queries: false, drafts: false };

const EMAIL = {
  from: "Alice <alice@example.com>",
  to: "me@example.com",
  replyTo: "alice@example.com",
  subject: "Checkout is broken",
  date: "2026-11-18T09:00:00.000Z",
  text: "Clicking Pay does nothing since this morning.",
  fullText: "Clicking Pay does nothing since this morning.",
  messageId: "<bug-1@example.com>",
  references: [],
};

let network: MemoryRelay;
let requester: Agent;
let model: MockLanguageModelV4;

const connectMail = async (scripted: MockLanguageModelV4) => {
  const mailHandle = await create({
    name: AGENT_NAME,
    network,
    ...AgentServices.profile(),
  });

  model = scripted;

  await mailHandle.connect(AgentServices.connection(model));
};

const run = async (skill: string, request: string) => {
  const task = await requester.propose(AGENT_NAME, request, {
    skill,
    input: {},
  });

  return task.result();
};

const instructionsOfCall = (call: number) =>
  conversationText(model.doStreamCalls[call]?.prompt);

const offeredTools = () =>
  model.doStreamCalls[0]?.tools?.map(({ name }) => name) ?? [];

testSkillFiles(GUIDES_DIR);

describe("skill files", () => {
  useMemoryMongo(database);

  beforeAll(async () => {
    await gmailServer.start();
  });

  afterAll(async () => {
    await gmailServer.stop();
  });

  beforeEach(async () => {
    gmailServer.reset();
    network = new MemoryRelay();
    requester = await (await create({ name: "alice", network })).connect();
  });

  it("ships the skills directory with the package", async () => {
    const manifest = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    );

    expect(manifest.files).toContain("skills");
  });

  it.each([
    ["gmail", "gmail-search"],
    ["outlook", "outlook-search"],
  ] as const)(
    "gives a %s task that writes queries the %s guide alone",
    async (provider, name) => {
      const guides = await GuideServices.for(provider, QUERIES_ONLY);
      const none = await GuideServices.for(provider, NO_NEEDS);

      expect(guides.map((guide) => guide.name)).toEqual([name]);
      expect(none).toEqual([]);
    },
  );

  it("adds the reply guide for a task that saves drafts", async () => {
    const guides = await GuideServices.for("gmail", {
      queries: true,
      drafts: true,
    });

    expect(guides.map((guide) => guide.name)).toEqual([
      "gmail-search",
      "reply-drafting",
    ]);
  });

  it("reads a guide by its name and a guide's file by its path", async () => {
    const guides = await GuideServices.for("outlook", QUERIES_ONLY);
    const readSkill = GuideServices.readTool(guides);

    expect(
      await readSkill.execute!({ name: "outlook-search" }, toolOptions),
    ).toContain("# Outlook search");

    expect(
      await readSkill.execute!(
        { name: "outlook-search/references/kql.md" },
        toolOptions,
      ),
    ).toContain("# KQL for Outlook mail");

    expect(
      await readSkill.execute!({ name: "gmail-search" }, toolOptions),
    ).toBe(
      "No skill is named gmail-search; the skills are outlook-search, " +
        "outlook-search/references/kql.md, outlook-search/references/recipes.md",
    );
  });

  it("lists the provider's search guide in the instructions, and reads its files through the tool", async () => {
    await connectMail(
      scriptedModel(
        () =>
          toolCallStep({
            toolName: "readSkill",
            input: { name: "gmail-search/references/recipes.md" },
          }),
        () => answerStep("No newsletters"),
      ),
    );

    await run(MANAGE_INBOX_SKILL, "How many newsletters do I have?");

    expect(offeredTools()).toContain("readSkill");
    expect(instructionsOfCall(0)).toContain("gmail-search: Writing Gmail");
    expect(instructionsOfCall(0)).toContain("references/operators.md");
    expect(instructionsOfCall(0)).not.toContain("outlook-search");
    expect(instructionsOfCall(1)).toContain("# Gmail query recipes");
  });

  it("offers no guide to a skill that writes no query", async () => {
    await connectMail(scriptedModel(() => answerStep("No rules yet")));
    await run(AUTO_DRAFT_REPLIES_SKILL, "Which rules do I have?");

    expect(offeredTools()).not.toContain("readSkill");
    expect(instructionsOfCall(0)).not.toContain("readSkill");
  });

  it("writes an auto-drafted reply with the reply guide, under the owner's instructions", async () => {
    const writer = new MockLanguageModelV4({
      doGenerate: [textResult("Thanks, we're on it.")],
    });

    const reply = await AutoDraftServices.writeReply(writer, EMAIL, "Be brief");
    const sent = conversationText(writer.doGenerateCalls[0]?.prompt);

    expect(reply).toBe("Thanks, we're on it.");
    expect(sent).toContain("Be brief");
    expect(sent).toContain("# Reply drafting");
    expect(sent).toContain("Answer what was asked, first.");
  });
});
