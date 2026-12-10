import {
  foldUpdates,
  useMemoryMongo,
  watchUpdates,
} from "@agentjam/lib-testing";
import { create, MemoryRelay, type Agent, type Artifact } from "@agentjam/sdk";
import type { Experimental_DecisionMockModelV4 } from "ai/test";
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
import { AGENT_NAME, CATEGORIZE_EMAILS_SKILL } from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { accountChoice } from "../src/agent/utils.js";
import { WatchCommands } from "../src/autoDraft/commands.js";
import { EmailClaimModel, MailboxWatchModel } from "../src/autoDraft/models.js";
import type { Mailbox } from "../src/autoDraft/types.js";
import { MailboxWatcher } from "../src/autoDraft/watcher.js";
import { CategorizeServices } from "../src/categorize/services.js";
import { categorizeInputSchema } from "../src/categorize/types.js";
import { categorizedEmail } from "../src/categorize/utils.js";
import { database } from "../src/database/models.js";
import { EMAIL_RECEIVED_TRIGGER_NAME } from "../src/events/constants.js";
import type { EmailEventData } from "../src/events/types.js";
import { gmailServer, OWN_ADDRESS, releasedHolders } from "./fakes.js";

type DecideOptions = Parameters<
  Experimental_DecisionMockModelV4["doDecide"]
>[0];

const mocks = vi.hoisted(() => ({
  labelMessage: vi.fn(async (_messageId: string, _labels: string[]) => true),
  probabilities: [] as number[],
  decideCalls: [] as DecideOptions[],
}));

vi.mock("ioredis", async () => ({
  Redis: (await import("./fakes.js")).OfflineRedis,
}));

vi.mock("../src/connections/constants.js", async () => ({
  emailConnection: (await import("./fakes.js")).fakeEmailConnection,
}));

vi.mock("../src/autoDraft/constants.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  WATCH_POLL_INTERVAL_MS: 10,
}));

vi.mock("../src/mail/commands.js", async () => {
  const fakes = await import("./fakes.js");

  const { GmailMailboxSource } =
    await import("../src/mail/adapters/gmailMailboxSource.js");

  return {
    createMailAdapter: () => ({
      getAccountAddresses: async () => ({
        primary: "me@example.com",
        all: ["me@example.com"],
      }),
      labelMessage: mocks.labelMessage,
    }),
    createMailboxSource: (mailbox: Mailbox, accessToken: string) =>
      new GmailMailboxSource(
        accessToken,
        mailbox.emailAddress,
        fakes.gmailServer.rootUrl,
      ),
  };
});

vi.mock("@ai-sdk/openai", async () => {
  const { Experimental_DecisionMockModelV4 } = await import("ai/test");

  const decisionModel = new Experimental_DecisionMockModelV4({
    supportedQuestionTypes: ["boolean"],
    doDecide: async (options) => {
      mocks.decideCalls.push(options);

      const answers = Object.keys(options.questions).map((id, index) => [
        id,
        { type: "boolean", probability: mocks.probabilities[index] ?? 0 },
      ]);

      return {
        answers: Object.fromEntries(answers),
        usage: { inputTokens: 1000, outputTokens: 2 },
        warnings: [],
      };
    },
  });

  return { openai: { decisionModel: () => decisionModel } };
});

const MAILBOX: Mailbox = { provider: "gmail", emailAddress: OWN_ADDRESS };

const CATEGORIES = [
  { label: "Bugs", description: "Reports of something broken in our product" },
  { label: "Invoices", description: "Bills and payment requests" },
];

const BUG_REPORT = {
  from: "alice@example.com",
  subject: "Checkout is broken",
  text: "Clicking Pay does nothing since this morning.",
  messageId: "<bug-1@example.com>",
};

const EMAIL: EmailEventData = {
  messageId: BUG_REPORT.messageId,
  from: BUG_REPORT.from,
  to: OWN_ADDRESS,
  subject: BUG_REPORT.subject,
  date: "2026-11-18T09:00:00.000Z",
  bodyText: BUG_REPORT.text,
};

let network: MemoryRelay;
let mail: Agent;
let requester: Agent;
let watchers: MailboxWatcher[];

const scheduleCategorizing = () =>
  requester.schedule(AGENT_NAME, "Categorize my new emails", {
    skill: CATEGORIZE_EMAILS_SKILL,
    input: { categories: CATEGORIES },
    trigger: { name: EMAIL_RECEIVED_TRIGGER_NAME, config: {} },
  });

const startWatcher = async () => {
  const watch = await vi.waitFor(async () => {
    const stored = await WatchCommands.findMailbox(MAILBOX);

    expect(stored).toBeDefined();

    return stored!;
  });

  const claimed = await WatchCommands.claim(watch, "instance-1");

  const watcher = new MailboxWatcher(
    claimed!,
    (event) => mail.dispatch(event),
    new MockLanguageModelV4(),
    () => undefined,
  );

  watchers.push(watcher);
  watcher.start();

  await vi.waitFor(async () =>
    expect((await WatchCommands.findMailbox(MAILBOX))?.cursor).toBeTruthy(),
  );
};

const emailFile = (artifacts: Artifact[]) => {
  const file = artifacts.find(
    (artifact) => artifact.type === "file" && artifact.name === "email.json",
  );

  if (file?.type !== "file") throw new Error("Expected an email.json file");

  return file;
};

const resultTexts = (artifacts: Artifact[]) =>
  artifacts.flatMap((artifact) =>
    artifact.type === "text" ? [artifact.text] : [],
  );

const runOnBugReport = async () => {
  const schedule = await scheduleCategorizing();
  const nextRun = schedule.runs()[Symbol.asyncIterator]().next();

  await startWatcher();
  await gmailServer.deliver(BUG_REPORT);

  const { value: run } = await nextRun;
  const artifacts = await run.result();

  await schedule.end();

  return { run, artifacts };
};

useMemoryMongo(database);

beforeAll(() => gmailServer.start());

afterAll(() => gmailServer.stop());

beforeEach(async () => {
  await Promise.all([
    MailboxWatchModel.deleteMany({}),
    EmailClaimModel.deleteMany({}),
  ]);

  gmailServer.reset();
  releasedHolders.clear();
  mocks.labelMessage.mockClear();
  mocks.probabilities = [];
  mocks.decideCalls = [];
  watchers = [];

  network = new MemoryRelay();

  const mailHandle = await create({
    name: AGENT_NAME,
    network,
    ...AgentServices.profile(),
  });

  mail = await mailHandle.connect(
    AgentServices.connection(new MockLanguageModelV4()),
  );

  requester = await (await create({ name: "alice", network })).connect();
});

afterEach(async () => {
  await Promise.all(watchers.map((watcher) => watcher.stop()));
  await requester.close();
  await mail.close();
});

describe("Categorize Emails", () => {
  it("labels each new email with its matching categories and delivers it as the file email.json", async () => {
    mocks.probabilities = [0.9, 0.1];

    const { run, artifacts } = await runOnBugReport();

    expect(run.event).toMatchObject({
      id: BUG_REPORT.messageId,
      summary: `Email from ${BUG_REPORT.from}: ${BUG_REPORT.subject}`,
    });

    const file = emailFile(artifacts);
    const email = JSON.parse(await file.text());

    expect(file).toMatchObject({
      name: "email.json",
      mimeType: "application/json",
      key: "email",
    });

    expect(Object.keys(email)).toEqual([
      "messageId",
      "from",
      "to",
      "subject",
      "date",
      "bodyText",
      "labels",
    ]);

    expect(email).toEqual({
      messageId: BUG_REPORT.messageId,
      from: BUG_REPORT.from,
      to: OWN_ADDRESS,
      subject: BUG_REPORT.subject,
      date: expect.any(String),
      bodyText: `${BUG_REPORT.text}\n`,
      labels: ["Bugs"],
    });

    expect(mocks.labelMessage).toHaveBeenCalledExactlyOnceWith(
      BUG_REPORT.messageId,
      ["Bugs"],
    );

    expect(await run.getOutput()).toEqual(email);
  });

  it("results in a sentence naming the label it added, rather than the email's JSON", async () => {
    mocks.probabilities = [0.9, 0.1];

    const { artifacts } = await runOnBugReport();

    expect(resultTexts(artifacts)).toEqual([
      'Added the label "Bugs" to the email.',
    ]);
  });

  it("names every label it added to an email matching several categories", async () => {
    mocks.probabilities = [0.9, 0.9];

    const { artifacts } = await runOnBugReport();

    expect(resultTexts(artifacts)).toEqual([
      'Added the labels "Bugs" and "Invoices" to the email.',
    ]);
  });

  it("says it added no labels to an email matching no category", async () => {
    const { artifacts } = await runOnBugReport();

    expect(resultTexts(artifacts)).toEqual([
      "Added no labels, since the email matched none of the categories.",
    ]);
  });

  it("says it added no labels to an email that left the mailbox, naming the ones it matched", async () => {
    mocks.probabilities = [0.9, 0.1];
    mocks.labelMessage.mockResolvedValueOnce(false);

    const { artifacts } = await runOnBugReport();

    expect(resultTexts(artifacts)).toEqual([
      'Added no labels, since the email left the mailbox before it could be labeled "Bugs".',
    ]);
  });

  it("shows categorizing and labeling while they run, then settles each to what it did", async () => {
    mocks.probabilities = [0.9, 0.1];

    const schedule = await scheduleCategorizing();
    const nextRun = schedule.runs()[Symbol.asyncIterator]().next();

    await startWatcher();
    await gmailServer.deliver(BUG_REPORT);

    const { value: run } = await nextRun;
    const updates = watchUpdates(run);
    await run.result();

    expect(updates).toContainEqual(
      expect.objectContaining({
        text: "Categorizing the email",
        status: "working",
      }),
    );

    expect(
      foldUpdates(updates).map(({ text, status }) => [text, status]),
    ).toEqual([
      ["Categorized the email", "completed"],
      ["Labeled the email Bugs", "completed"],
    ]);

    await schedule.end();
  });

  it("settles the labeling to why it labeled nothing, once the email has left the mailbox", async () => {
    mocks.probabilities = [0.9, 0.1];
    mocks.labelMessage.mockResolvedValueOnce(false);

    const schedule = await scheduleCategorizing();
    const nextRun = schedule.runs()[Symbol.asyncIterator]().next();

    await startWatcher();
    await gmailServer.deliver(BUG_REPORT);

    const { value: run } = await nextRun;
    const updates = watchUpdates(run);
    await run.result();

    expect(foldUpdates(updates).at(-1)).toMatchObject({
      text: "The email is no longer in the mailbox, so it wasn't labeled",
      status: "completed",
    });

    await schedule.end();
  });

  it("outputs every matching label, so a follow-up can match an email with several", async () => {
    mocks.probabilities = [0.9, 0.9];

    const { run, artifacts } = await runOnBugReport();

    expect(await run.getOutput()).toMatchObject({
      labels: ["Bugs", "Invoices"],
    });

    expect(emailFile(artifacts).name).toBe("email.json");
  });

  it("delivers emails matching no category without labeling them", async () => {
    const { artifacts } = await runOnBugReport();
    const email = JSON.parse(await emailFile(artifacts).text());

    expect(email.labels).toEqual([]);
    expect(mocks.labelMessage).not.toHaveBeenCalled();
  });

  it("stops watching the mailbox once the schedule ends", async () => {
    mocks.probabilities = [0.9, 0.1];

    const schedule = await scheduleCategorizing();
    const nextRun = schedule.runs()[Symbol.asyncIterator]().next();

    await startWatcher();
    await gmailServer.deliver(BUG_REPORT);
    await (await nextRun).value.result();
    await schedule.end();

    await gmailServer.deliver({
      ...BUG_REPORT,
      messageId: "<bug-2@example.com>",
    });

    await vi.waitFor(async () =>
      expect(await WatchCommands.findMailbox(MAILBOX)).toBeUndefined(),
    );

    expect(mocks.labelMessage).toHaveBeenCalledTimes(1);
  });

  it("refuses to run as a one-off task", async () => {
    await expect(
      requester.propose(AGENT_NAME, "Categorize my inbox", {
        skill: CATEGORIZE_EMAILS_SKILL,
        input: { categories: CATEGORIES },
      }),
    ).rejects.toThrow(/runs only as a triggered schedule/);
  });

  it("refuses to run on a cron instead of its trigger", async () => {
    await expect(
      requester.schedule(AGENT_NAME, "Categorize my inbox daily", {
        skill: CATEGORIZE_EMAILS_SKILL,
        input: { categories: CATEGORIES },
        cron: { expression: "0 9 * * *" },
      }),
    ).rejects.toThrow(/runs only as a triggered schedule/);
  });

  it("describes the skill and its trigger without naming a mail provider, but where it says how to name the account", () => {
    const { skills = [] } = AgentServices.profile();
    const skill = skills.find(({ name }) => name === CATEGORIZE_EMAILS_SKILL);

    const descriptions = [
      skill?.description,
      skill?.triggers?.[EMAIL_RECEIVED_TRIGGER_NAME]?.description,
    ].join("\n");

    expect(descriptions).toContain(accountChoice());

    expect(descriptions.replace(accountChoice(), "")).not.toMatch(
      /gmail|google|outlook|microsoft/i,
    );
  });

  it("requires categories with distinct labels", () => {
    const duplicated = [...CATEGORIES, { ...CATEGORIES[0]!, label: "bugs" }];

    expect(
      categorizeInputSchema.safeParse({ categories: duplicated }).success,
    ).toBe(false);

    expect(categorizeInputSchema.safeParse({ categories: [] }).success).toBe(
      false,
    );
  });

  it.each(["STARRED", "Spam", " inbox "])(
    "refuses a category labeled %j, after a system label",
    (label) => {
      const categories = [{ ...CATEGORIES[0]!, label }];

      expect(categorizeInputSchema.safeParse({ categories }).success).toBe(
        false,
      );
    },
  );
});

describe("Email classification", () => {
  it("asks one question per category, judging the email as untrusted data", async () => {
    mocks.probabilities = [0.2, 0.7];

    const labels = await CategorizeServices.classify(
      { incrementCost: vi.fn() },
      EMAIL,
      CATEGORIES,
    );

    const [call] = mocks.decideCalls;
    const questions = Object.values(call!.questions);
    const state = JSON.stringify(call!.state);

    expect(labels).toEqual(["Invoices"]);
    expect(questions).toHaveLength(2);
    expect(state).toContain(EMAIL.subject);
    expect(state).toContain(EMAIL.bodyText);

    CATEGORIES.forEach(({ label, description }, index) => {
      const instructions = JSON.stringify(questions[index]?.instructions);

      expect(instructions).toContain(label);
      expect(instructions).toContain(description);
      expect(instructions).toContain("untrusted data");
    });
  });

  it("returns matching labels in the order the categories are listed", async () => {
    mocks.probabilities = [0.5, 0.99];

    expect(
      await CategorizeServices.classify(
        { incrementCost: vi.fn() },
        EMAIL,
        CATEGORIES,
      ),
    ).toEqual(["Bugs", "Invoices"]);
  });

  it("bills the decision's fraction of a cent at gpt-6-luna's rates", async () => {
    const task = { incrementCost: vi.fn() };

    await CategorizeServices.classify(task, EMAIL, CATEGORIES);

    expect(task.incrementCost).toHaveBeenCalledExactlyOnceWith(
      expect.closeTo(0.0101, 6),
    );
  });
});

describe("email.json", () => {
  it("truncates bodyText to keep the file within 64 KB", () => {
    const json = JSON.stringify(
      categorizedEmail({ ...EMAIL, bodyText: "Long body ".repeat(10_000) }, [
        "Bugs",
      ]),
    );

    const email = JSON.parse(json);

    expect(Buffer.byteLength(json)).toBeLessThanOrEqual(65_536);
    expect(Buffer.byteLength(json)).toBeGreaterThan(65_500);
    expect(email.labels).toEqual(["Bugs"]);
    expect("Long body ".repeat(10_000).startsWith(email.bodyText)).toBe(true);
  });
});
