import { artifactText } from "@agentjam/lib-testing";
import { create, type Agent, type JsonObject } from "@agentjam/sdk";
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
import { AGENT_NAME as MAIL_NAME } from "../../agents/mail/src/agent/constants.js";
import { AgentServices as MailServices } from "../../agents/mail/src/agent/services.js";
import { gmailMailbox } from "../../agents/mail/tests/bulkFakes.js";
import {
  answerStep,
  scriptedModel,
  toolCallStep,
} from "../../agents/mail/tests/modelFakes.js";
import {
  DRAFT_OUTREACH_SKILL,
  AGENT_NAME as SALES_NAME,
} from "../../agents/sales/src/agent/constants.js";
import { AgentServices as SalesServices } from "../../agents/sales/src/agent/services.js";
import {
  MANAGE_INBOX_MAX_PRICE_CENTS,
  MANAGE_INBOX_SKILL,
} from "../../agents/sales/src/outreach/constants.js";
import type { OutreachReport } from "../../agents/sales/src/outreach/types.js";
import { expectFits } from "./contracts.js";
import { addressOf, RecordingRelay } from "./fakes.js";

vi.mock("ioredis", async () => ({
  Redis: (await import("../../agents/mail/tests/fakes.js")).OfflineRedis,
}));

vi.mock("../../agents/mail/src/connections/constants.js", async () => ({
  emailConnection: (await import("../../agents/mail/tests/fakes.js"))
    .fakeEmailConnection,
}));

vi.mock("../../agents/mail/src/mail/commands.js", async () => {
  const { gmailServer } = await import("../../agents/mail/tests/fakes.js");

  const { GmailAdapter } =
    await import("../../agents/mail/src/mail/adapters/gmail.js");

  return {
    createMailAdapter: (_provider: string, accessToken: string) =>
      new GmailAdapter(accessToken, gmailServer.rootUrl),
  };
});

const SALES = addressOf(SALES_NAME);

const MAIL = addressOf(MAIL_NAME);

const ADA = {
  name: "Ada Lovelace",
  title: "Head of Support",
  company: "Acme",
  email: "ada@acme.com",
};

const EMAIL = {
  subject: "ticket routing",
  body: "Hi Ada,\n\nRouting gets hard at about forty agents.\nQueue sends each ticket to the right person.\n\nWorth a look?\n\nCarol",
};

let network: RecordingRelay;
let agents: Agent[];
let human: Agent;
let mailModel: MockLanguageModelV4;

const writingModel = (toolName: "saveDraft" | "sendEmail") =>
  scriptedModel(
    (prompt) =>
      toolCallStep({
        toolName,
        input: {
          to: [/"email":"([^"]+)"/.exec(prompt)![1]!],
          ...EMAIL,
          ...(/"threadId":"([^"]+)"/.test(prompt)
            ? { threadId: /"threadId":"([^"]+)"/.exec(prompt)![1]! }
            : {}),
        },
      }),
    () => answerStep("Wrote to Ada"),
  );

const draftOutreach = async (
  prospects: JsonObject[],
  input: JsonObject = {},
) => {
  const outreach = await human.propose(SALES, "Write to my prospects", {
    skill: DRAFT_OUTREACH_SKILL,
    input: {
      offer:
        "Queue, a ticket router for support teams. Globex cut its first response time by 40% with it.",
      sender: "Carol Danvers, founder of Queue",
      prospects,
      ...input,
    },
  });

  const report = JSON.parse(
    artifactText(await outreach.result(), "draft-outreach.json"),
  ) as OutreachReport;

  const [request, ...others] = network.proposalsTo(MAIL);

  expect(others).toEqual([]);

  return { report, request: request! };
};

const connectAgents = async (toolName: "saveDraft" | "sendEmail") => {
  mailModel = writingModel(toolName);

  const salesHandle = await create({
    name: SALES,
    network,
    ...SalesServices.profile(),
  });

  const mailHandle = await create({
    name: MAIL,
    network,
    ...MailServices.profile(),
  });

  human = await (await create({ name: "carol", network })).connect();

  agents = [
    human,
    await salesHandle.connect(
      SalesServices.connection(
        (model) => new MockLanguageModelV4({ modelId: model }),
      ),
    ),
    await mailHandle.connect(MailServices.connection(mailModel)),
  ];
};

const promptOf = (model: MockLanguageModelV4) =>
  JSON.stringify(model.doStreamCalls[0]!.prompt);

beforeAll(() => gmailMailbox.start());
afterAll(() => gmailMailbox.stop());

beforeEach(() => {
  gmailMailbox.reset("Receipts");
  network = new RecordingRelay();
  agents = [];
});

afterEach(async () => {
  await Promise.all(agents.map((agent) => agent.close()));
});

describe("The sales agent's outreach, written by the mail agent", () => {
  it("has Manage Inbox write the email from prospects.json and save it as a draft, and reads it back from emails.json", async () => {
    await connectAgents("saveDraft");

    const { report, request } = await draftOutreach([ADA]);

    expect(request).toMatchObject({
      from: SALES,
      skill: MANAGE_INBOX_SKILL,
      input: { allowSending: false },
      maxPriceCents: MANAGE_INBOX_MAX_PRICE_CENTS,
    });

    await expectFits(request, MailServices.profile(), undefined);

    const [draft] = gmailMailbox.drafts();

    expect(draft).toMatchObject({ to: [ADA.email], ...EMAIL });
    expect(gmailMailbox.sent()).toEqual([]);

    expect(report.emails).toEqual([
      {
        name: ADA.name,
        to: ADA.email,
        status: "drafted",
        draftId: draft?.id,
        threadId: draft?.threadId,
        ...EMAIL,
      },
    ]);

    const prompt = promptOf(mailModel);

    expect(prompt).toContain("prospects.json");
    expect(prompt).toContain("Title: Head of Support");
    expect(prompt).toContain("# Cold email");

    expect(
      mailModel.doStreamCalls[0]!.tools?.map(({ name }) => name),
    ).not.toContain("sendEmail");
  });

  it("writes a follow-up in the prospect's thread", async () => {
    await connectAgents("saveDraft");

    const threadId = gmailMailbox.threadOf(
      await gmailMailbox.deliver({
        from: "Ada Lovelace <ada@acme.com>",
        subject: "Routing tickets",
        text: "How does Queue route tickets?",
        messageId: "<ada-1@acme.com>",
      }),
    );

    const { report, request } = await draftOutreach([{ ...ADA, threadId }]);

    await expectFits(request, MailServices.profile(), undefined);

    expect(gmailMailbox.drafts()).toEqual([
      expect.objectContaining({ threadId }),
    ]);

    expect(report.emails).toMatchObject([{ threadId, status: "drafted" }]);
  });

  it("has Manage Inbox send the email when the requester turns sending on", async () => {
    await connectAgents("sendEmail");

    const { report, request } = await draftOutreach([ADA], {
      allowSending: true,
    });

    expect(request.input).toEqual({ allowSending: true });

    await expectFits(request, MailServices.profile(), undefined);

    const [sent] = gmailMailbox.sent();

    expect(sent).toMatchObject({ to: [ADA.email], ...EMAIL });
    expect(gmailMailbox.drafts()).toEqual([]);

    expect(report.emails).toEqual([
      {
        name: ADA.name,
        to: ADA.email,
        status: "sent",
        threadId: sent?.threadId,
        ...EMAIL,
      },
    ]);
  });
});
