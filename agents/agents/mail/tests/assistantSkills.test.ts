import { artifactText, useMemoryMongo } from "@agentjam/lib-testing";
import {
  create,
  MemoryRelay,
  type Agent,
  type IncomingTask,
} from "@agentjam/sdk";
import type { MockLanguageModelV4 } from "ai/test";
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
import {
  AGENT_NAME,
  AUTO_DRAFT_REPLIES_SKILL,
  DAILY_BRIEFING_SKILL,
  FOLLOW_UP_REMINDERS_SKILL,
  MANAGE_INBOX_SKILL,
} from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { BulkPlanModel } from "../src/bulk/models.js";
import { database } from "../src/database/models.js";
import { gmailServer, headerOf, OWN_ADDRESS } from "./fakes.js";
import {
  answerStep,
  conversationText,
  extractingModel,
  lastPlanId,
  scriptedModel,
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

const DAY_MS = 24 * 60 * 60 * 1000;

const QUERY_TOOLS = ["countEmails", "listEmails", "readSkill"];

const SKILL_TOOLS = [
  [DAILY_BRIEFING_SKILL, ["searchEmails", "readThread", ...QUERY_TOOLS]],
  [
    FOLLOW_UP_REMINDERS_SKILL,
    [
      "searchEmails",
      "readThread",
      ...QUERY_TOOLS,
      "findUnanswered",
      "saveDraft",
    ],
  ],
  [
    MANAGE_INBOX_SKILL,
    [
      "searchEmails",
      "readThread",
      "listLabels",
      "addLabels",
      "removeLabels",
      "archiveThreads",
      "markThreadsRead",
      "trashThreads",
      ...QUERY_TOOLS,
      "listSubscriptions",
      "extractInvoices",
      "extractEvents",
      "saveDraft",
      "previewBulkChange",
      "applyBulkChange",
      "undoBulkChange",
      "listBulkChanges",
    ],
  ],
] as const;

const CHANGING_TOOLS = [
  "trashThreads",
  "archiveThreads",
  "markThreadsRead",
  "addLabels",
  "removeLabels",
  "saveDraft",
  "sendEmail",
  "sendDraft",
  "previewBulkChange",
  "applyBulkChange",
  "undoBulkChange",
];

const NEWSLETTER_QUERY = "from:news@example.com";

const newsletter = (issue: number) => ({
  from: "Checkout News <news@example.com>",
  subject: `This week in checkout #${issue}`,
  text: `Issue ${issue} of the newsletter.`,
  headers: {
    "List-Unsubscribe":
      "<https://news.example.com/u/abc>, <mailto:leave@news.example.com?subject=unsubscribe%20abc>",
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  },
});

const INVOICE = {
  vendor: "Acme",
  invoiceNumber: "INV-100",
  invoiceDate: "2026-01-05",
  dueDate: null,
  currency: "USD",
  total: 120.5,
  tax: null,
  status: "due",
};

const EVENT = {
  title: "Dinner with Alice",
  start: "2026-07-04T18:30",
  end: null,
  timeZone: "America/New_York",
  location: null,
  notes: null,
};

let network: MemoryRelay;
let mail: Agent | undefined;
let requester: Agent;
let model: MockLanguageModelV4;
let billedCents: number[];

const connectMail = async (scripted: MockLanguageModelV4) => {
  const mailHandle = await create({
    name: AGENT_NAME,
    network,
    ...AgentServices.profile(),
  });

  model = scripted;

  mail = await mailHandle.connect({
    ...AgentServices.connection(model),
    onTaskStarted: (task: IncomingTask) => {
      const incrementCost = task.incrementCost.bind(task);

      vi.spyOn(task, "incrementCost").mockImplementation((costCents) => {
        billedCents.push(costCents);
        incrementCost(costCents);
      });
    },
  });
};

const run = async (skill: string, request: string) => {
  const task = await requester.propose(AGENT_NAME, request, {
    skill,
    input: {},
  });

  return task.result();
};

const promptOfCall = (call: number) =>
  conversationText(model.doStreamCalls[call]?.prompt);

const offeredTools = () =>
  model.doStreamCalls[0]?.tools?.map(({ name }) => name) ?? [];

const toolDescription = (toolName: string) => {
  const offered = model.doStreamCalls[0]?.tools?.find(
    ({ name }) => name === toolName,
  );

  return offered?.type === "function" ? offered.description : undefined;
};

const writes = () =>
  gmailServer.requests
    .filter(({ method }) => method !== "GET")
    .map(({ method, path }) => `${method} ${path}`);

const inInbox = (from: string) =>
  gmailServer.messages.filter(
    ({ raw, labelIds }) =>
      (headerOf(raw, "From") ?? "").includes(from) &&
      labelIds.includes("INBOX"),
  ).length;

useMemoryMongo(database);

beforeAll(async () => {
  await gmailServer.start();
});

afterAll(async () => {
  await gmailServer.stop();
});

beforeEach(async () => {
  await BulkPlanModel.deleteMany({});
  gmailServer.reset();
  network = new MemoryRelay();
  mail = undefined;
  billedCents = [];
  requester = await (await create({ name: "alice", network })).connect();

  for (const issue of [1, 2, 3, 4, 5]) {
    await gmailServer.deliver(newsletter(issue));
  }

  await gmailServer.deliver({
    from: "alice@example.com",
    subject: "Lunch on Friday",
    text: "Are you free?",
  });
});

afterEach(async () => {
  await requester.close();
  await mail?.close();
});

describe("the skills that work from the date", () => {
  it("lists each on the profile, taking the account every mail skill takes", () => {
    const { skills = [] } = AgentServices.profile();

    for (const [name] of SKILL_TOOLS) {
      const skill = skills.find((candidate) => candidate.name === name);

      expect(skill?.connections).toHaveLength(1);
      expect(skill?.input).toBeDefined();
    }
  });

  it.each(SKILL_TOOLS)(
    "gives %s its own tools, and tells it the time",
    async (skill, toolNames) => {
      await connectMail(scriptedModel(() => answerStep("Done")));
      await run(skill, "Go ahead");

      expect(offeredTools().toSorted()).toEqual([...toolNames].toSorted());

      expect(promptOfCall(0)).toMatch(
        /It is now \d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z, in UTC/,
      );
    },
  );

  it("leaves the time out of a skill that doesn't work from the date", async () => {
    await connectMail(scriptedModel(() => answerStep("Done")));
    await run(AUTO_DRAFT_REPLIES_SKILL, "Which rules do I have?");

    expect(promptOfCall(0)).not.toContain("It is now");
  });
});

describe("Daily Briefing", () => {
  it("lists every email of the period past one page, with no tool that changes the mailbox", async () => {
    await connectMail(
      scriptedModel(
        () =>
          toolCallStep({
            toolName: "listEmails",
            input: { query: "in:inbox" },
          }),
        () => answerStep("One email needs a reply: Lunch on Friday"),
      ),
    );

    const [artifact] = await run(DAILY_BRIEFING_SKILL, "Brief me");

    expect(artifact).toMatchObject({
      text: "One email needs a reply: Lunch on Friday",
    });

    expect(promptOfCall(1)).toContain('"matched":6');
    expect(promptOfCall(1)).toContain('"subject":"Lunch on Friday"');
    expect(promptOfCall(1)).toContain('"subject":"This week in checkout #1"');

    expect(
      CHANGING_TOOLS.filter((name) => offeredTools().includes(name)),
    ).toEqual([]);

    expect(writes()).toEqual([]);
  });
});

describe("Follow-up Reminders", () => {
  let threadId: string;

  beforeEach(async () => {
    ({ threadId } = await gmailServer.deliver(
      {
        from: OWN_ADDRESS,
        to: "Bob <bob@example.com>",
        subject: "Quote for the Q3 order",
        text: "Could you send the quote?",
        messageId: "<quote-1@example.com>",
      },
      {
        labelIds: ["SENT"],
        receivedAt: new Date(Date.now() - 5 * DAY_MS - 60_000),
      },
    ));
  });

  it("finds the unanswered thread and saves a follow-up in it as a draft, sending nothing", async () => {
    await connectMail(
      scriptedModel(
        () =>
          toolCallStep({
            toolName: "findUnanswered",
            input: { query: "in:sent" },
          }),
        () =>
          toolCallStep({
            toolName: "saveDraft",
            input: {
              to: [],
              subject: "",
              body: "Hi Bob, checking in on the quote.",
              threadId,
            },
          }),
        () => answerStep("Saved one follow-up draft"),
      ),
    );

    await run(FOLLOW_UP_REMINDERS_SKILL, "Draft nudges for what's unanswered");

    const [draft] = gmailServer.drafts;

    expect(promptOfCall(0)).toContain("reply-drafting: ");
    expect(promptOfCall(1)).toContain('"unansweredCount":1');
    expect(promptOfCall(1)).toContain('"waitingDays":5');
    expect(promptOfCall(2)).toContain(`"draftId":"${draft?.id}"`);
    expect(gmailServer.drafts).toHaveLength(1);
    expect(draft?.message.threadId).toBe(threadId);
    expect(headerOf(draft!.message.raw, "To")).toContain("bob@example.com");

    expect(headerOf(draft!.message.raw, "Subject")).toBe(
      "Re: Quote for the Q3 order",
    );

    expect(headerOf(draft!.message.raw, "In-Reply-To")).toBe(
      "<quote-1@example.com>",
    );

    expect(writes()).toEqual(["POST /drafts"]);
  });

  it("tells the model where the provider keeps sent email, in the tool that searches it", async () => {
    await connectMail(scriptedModel(() => answerStep("Nothing is waiting")));
    await run(FOLLOW_UP_REMINDERS_SKILL, "What is still unanswered?");

    expect(toolDescription("findUnanswered")).toContain(
      "The user's sent email is `in:sent` in a Gmail query",
    );
  });

  it("tells the model when a draft's thread isn't in the mailbox, and saves nothing", async () => {
    await connectMail(
      scriptedModel(
        () =>
          toolCallStep({
            toolName: "saveDraft",
            input: { to: [], subject: "", body: "Hi", threadId: "no-thread" },
          }),
        () => answerStep("That thread is gone"),
      ),
    );

    await run(FOLLOW_UP_REMINDERS_SKILL, "Nudge Bob");

    expect(promptOfCall(1)).toContain(
      "Refused: The mailbox has no email to reply to",
    );

    expect(gmailServer.drafts).toEqual([]);
    expect(writes()).toEqual([]);
  });
});

describe("Manage Inbox's mailing list cleanup", () => {
  it("reports how to leave a list, drafts the email that leaves it, and archives its email after a dry run", async () => {
    await connectMail(
      scriptedModel(
        () =>
          toolCallStep({
            toolName: "listSubscriptions",
            input: { query: NEWSLETTER_QUERY },
          }),
        () =>
          toolCallStep({
            toolName: "saveDraft",
            input: {
              to: ["leave@news.example.com"],
              subject: "unsubscribe abc",
              body: "Please unsubscribe me.",
            },
          }),
        () =>
          toolCallStep({
            toolName: "previewBulkChange",
            input: { query: NEWSLETTER_QUERY, change: { action: "archive" } },
          }),
        (prompt) =>
          toolCallStep({
            toolName: "applyBulkChange",
            input: { planId: lastPlanId(prompt) },
          }),
        () => answerStep("Archived 5 newsletters"),
      ),
    );

    await run(
      MANAGE_INBOX_SKILL,
      "Get me off the checkout newsletter and archive what it sent",
    );

    const [draft] = gmailServer.drafts;

    expect(promptOfCall(1)).toContain('"sender":"news@example.com"');
    expect(promptOfCall(1)).toContain('"count":5');

    expect(promptOfCall(1)).toContain(
      '"links":["https://news.example.com/u/abc"]',
    );

    expect(promptOfCall(1)).toContain('"oneClick":true');
    expect(promptOfCall(3)).toContain('"matched":5');
    expect(promptOfCall(4)).toContain('"changed":5');
    expect(gmailServer.drafts).toHaveLength(1);
    expect(headerOf(draft!.message.raw, "To")).toBe("leave@news.example.com");
    expect(headerOf(draft!.message.raw, "Subject")).toBe("unsubscribe abc");
    expect(headerOf(draft!.message.raw, "In-Reply-To")).toBeUndefined();
    expect(inInbox("news@example.com")).toBe(0);
    expect(inInbox("alice@example.com")).toBe(1);
    expect(writes().filter((write) => /send/i.test(write))).toEqual([]);
  });
});

describe("Manage Inbox's extractions", () => {
  beforeEach(async () => {
    await gmailServer.deliver({
      from: "Acme Billing <billing@acme.example>",
      subject: "Invoice INV-100 from Acme",
      text: "Your statement: invoice INV-100 for $120.50. Dinner on July 4 at 6:30pm.",
    });
  });

  it("delivers invoices.csv beside its answer, and gives the model the counts rather than the file", async () => {
    await connectMail(
      extractingModel(
        () => ({ invoices: [INVOICE] }),
        () =>
          toolCallStep({
            toolName: "extractInvoices",
            input: { query: "subject:invoice" },
          }),
        () => answerStep("Found 1 invoice, 120.50 USD in total"),
      ),
    );

    const artifacts = await run(MANAGE_INBOX_SKILL, "Pull out my invoices");
    const csv = artifactText(artifacts, "invoices.csv");

    expect(csv.split("\r\n")[1]).toMatch(
      /^2026-01-05,Acme,INV-100,,USD,120\.5,,due,/,
    );

    expect(csv).toContain("Invoice INV-100 from Acme");

    expect(
      artifacts.some(
        (artifact) =>
          artifact.type === "text" &&
          artifact.text === "Found 1 invoice, 120.50 USD in total",
      ),
    ).toBe(true);

    expect(promptOfCall(1)).toContain('"invoices":1');
    expect(promptOfCall(1)).toContain('"artifact":"invoices.csv"');

    expect(promptOfCall(1)).toContain(
      '"totals":[{"currency":"USD","total":120.5,"invoices":1}]',
    );

    expect(model.doGenerateCalls).toHaveLength(1);
    expect(writes()).toEqual([]);
  });

  it("bills the email it reads to the task, beside the steps of the tool loop", async () => {
    await connectMail(
      extractingModel(
        () => ({ invoices: [INVOICE] }),
        () =>
          toolCallStep({
            toolName: "extractInvoices",
            input: { query: "subject:invoice" },
          }),
        () => answerStep("Found 1 invoice"),
      ),
    );

    await run(MANAGE_INBOX_SKILL, "Pull out my invoices");

    expect(billedCents.toSorted((a, b) => a - b)).toEqual([
      expect.closeTo(0.015, 6),
      expect.closeTo(0.15, 6),
      expect.closeTo(0.15, 6),
    ]);
  });

  it("delivers events.ics for a request about events", async () => {
    await connectMail(
      extractingModel(
        () => ({ events: [EVENT] }),
        () =>
          toolCallStep({
            toolName: "extractEvents",
            input: { query: "subject:invoice" },
          }),
        () => answerStep("Found 1 event"),
      ),
    );

    const artifacts = await run(
      MANAGE_INBOX_SKILL,
      "Put the dinner in a calendar file",
    );

    const ics = artifactText(artifacts, "events.ics");

    expect(ics).toContain("BEGIN:VCALENDAR\r\n");
    expect(ics).toContain("SUMMARY:Dinner with Alice\r\n");
    expect(ics).toContain("DTSTART:20260704T223000Z\r\n");
    expect(promptOfCall(1)).toContain('"events":1');
    expect(writes()).toEqual([]);
  });

  it("refuses a folder on Gmail before reading anything", async () => {
    await connectMail(
      extractingModel(
        () => ({ invoices: [INVOICE] }),
        () =>
          toolCallStep({
            toolName: "extractInvoices",
            input: { query: "subject:invoice", folder: "inbox" },
          }),
        () => answerStep("Retrying with in:inbox"),
      ),
    );

    await run(MANAGE_INBOX_SKILL, "Pull out the invoices in my inbox");

    expect(promptOfCall(1)).toContain('Refused: Gmail takes no "folder"');
    expect(model.doGenerateCalls).toHaveLength(0);
  });
});
