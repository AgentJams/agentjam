import { artifactText } from "@agentjam/lib-testing";
import {
  AgentDeclinedError,
  create,
  MemoryRelay,
  type Agent,
  type Artifact,
  type JsonObject,
  type Relay,
} from "@agentjam/sdk";
import type { MockLanguageModelV4 } from "ai/test";
import { readdir, readFile } from "node:fs/promises";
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
import { MAX_SENT_PER_TASK } from "../src/compose/constants.js";
import { gmailMailbox, outlookMailbox } from "./bulkFakes.js";
import { gmailServer, headerOf, OWN_ADDRESS } from "./fakes.js";
import { answerStep, scriptedModel, toolCallStep } from "./modelFakes.js";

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

const BUG_REPORT = {
  from: "Alice <alice@example.com>",
  subject: "Checkout is broken",
  text: "Clicking Pay does nothing since this morning.",
  messageId: "<bug-1@example.com>",
};

const LUNCH = {
  to: ["amy@example.com"],
  subject: "Lunch on Friday",
  body: "Are you free at noon?",
};

const REPLY = { to: [], subject: "", body: "Thanks, we're looking into it." };

const SENDING_CODE =
  /drafts\.send|messages\.send|sendMail|\/send\b|\/reply\b|\/replyAll\b|\/forward\b|createTransport/;

const SENDING_CALLS = /\.sendDraft\(|ComposeServices\.send/;

const SEND_TOOLS = /SEND_TOOL_NAMES|"send(Email|Draft)"/;

const skillNamed = (skillName: string) =>
  AgentServices.profile().skills!.find(({ name }) => name === skillName)!;

const sending = (...calls: { toolName: string; input: JsonObject }[]) =>
  scriptedModel(
    () => toolCallStep(...calls),
    (prompt) => answerStep(prompt),
  );

const answerOf = (artifacts: Artifact[]) =>
  artifacts.find(({ type, name }) => type === "text" && name === undefined);

const sourcesMatching = async (pattern: RegExp, within = "") => {
  const sourceDir = new URL("../src/", import.meta.url);
  const paths = await readdir(sourceDir, { recursive: true });

  const sources = await Promise.all(
    paths
      .filter((path) => path.startsWith(within) && path.endsWith(".ts"))
      .map(async (path) => ({
        path,
        text: await readFile(new URL(path, sourceDir), "utf8"),
      })),
  );

  return sources
    .filter(({ text }) => pattern.test(text))
    .map(({ path }) => path)
    .toSorted();
};

describe.each([gmailMailbox, outlookMailbox])(
  "sending a draft in $provider",
  (mailbox) => {
    beforeAll(() => mailbox.start());
    afterAll(() => mailbox.stop());
    beforeEach(() => mailbox.reset("Receipts"));

    const adapter = () => mailbox.adapter();

    it("reads a draft and sends it as it stands, taking it out of the drafts", async () => {
      const draftId = await adapter().createDraft(LUNCH);
      const [saved] = mailbox.drafts();
      const draft = await adapter().readDraft(draftId);

      expect(draft).toEqual({
        id: draftId,
        threadId: saved?.threadId,
        subject: LUNCH.subject,
        recipients: LUNCH.to,
      });

      await adapter().sendDraft(draft.id);

      expect(mailbox.drafts()).toEqual([]);

      expect(mailbox.sent()).toEqual([
        expect.objectContaining({ ...LUNCH, threadId: saved?.threadId }),
      ]);
    });

    it("finds a draft by the id of its message, as a search lists it", async () => {
      const draftId = await adapter().createDraft(LUNCH);
      const [saved] = mailbox.drafts();
      const [message] = await adapter().describeThread(saved!.threadId);

      expect(message?.draft).toBe(true);
      expect((await adapter().readDraft(message!.id)).id).toBe(draftId);
    });

    it("sends a reply in the thread it answers", async () => {
      const threadId = mailbox.threadOf(await mailbox.deliver(BUG_REPORT));
      const draftId = await adapter().createDraft({ ...REPLY, threadId });

      await adapter().sendDraft((await adapter().readDraft(draftId)).id);

      expect(mailbox.sent()).toEqual([
        expect.objectContaining({
          threadId,
          to: ["alice@example.com"],
          subject: "Re: Checkout is broken",
          body: REPLY.body,
        }),
      ]);
    });

    it("refuses an id that isn't a draft's, and sends nothing", async () => {
      const received = await mailbox.deliver(BUG_REPORT);

      for (const draftId of [received, "no-such-draft"]) {
        await expect(adapter().readDraft(draftId)).rejects.toThrow(
          AgentDeclinedError,
        );
      }

      expect(mailbox.sent()).toEqual([]);
    });

    it("asks the provider only to save the draft and to send it", async () => {
      const draftId = await adapter().createDraft(LUNCH);

      await adapter().sendDraft((await adapter().readDraft(draftId)).id);

      const writes = mailbox
        .writes()
        .map(({ method, path }) =>
          `${method} ${path}`.replace(/AAMk\d+/, ":id"),
        );

      expect(writes).toEqual(
        mailbox.provider === "gmail"
          ? ["POST /drafts", "POST /drafts/send"]
          : ["POST /me/messages", "POST /me/messages/:id/send"],
      );
    });
  },
);

describe("sending in Manage Inbox", () => {
  let network: MemoryRelay;
  let mail: Agent | undefined;
  let requester: Agent;
  let commitRefusal: Error | undefined;
  let sentAtCommit: number[];

  const watchingCommits = (relay: Relay): Relay =>
    // WARNING: MemoryRelay ignores commits, so this records how many emails had gone out at each commit, and
    // stands in for a relay that refuses one.
    ({
      create: (name, profile) => relay.create(name, profile),
      update: (name, profile) => relay.update(name, profile),
      connect: async (name, receive, events, options) => {
        const connection = await relay.connect(name, receive, events, options);
        const send = connection.send.bind(connection);

        connection.send = async (envelope) => {
          if (envelope.type === "task.commit") {
            if (commitRefusal) throw commitRefusal;
            sentAtCommit.push(gmailServer.sent.length);
          }

          return send(envelope);
        };

        return connection;
      },
    });

  const manage = async (text: string, model: MockLanguageModelV4) => {
    const mailHandle = await create({
      name: AGENT_NAME,
      network: watchingCommits(network),
      ...AgentServices.profile(),
    });

    mail = await mailHandle.connect(AgentServices.connection(model));

    const task = await requester.propose(AGENT_NAME, text, {
      skill: MANAGE_INBOX_SKILL,
      input: { allowSending: true },
    });

    return task.result();
  };

  beforeAll(() => gmailMailbox.start());
  afterAll(() => gmailMailbox.stop());

  beforeEach(async () => {
    gmailMailbox.reset("Receipts");
    commitRefusal = undefined;
    sentAtCommit = [];
    network = new MemoryRelay();
    mail = undefined;
    requester = await (await create({ name: "alice", network })).connect();
  });

  afterEach(async () => {
    await requester.close();
    await mail?.close();
  });

  it("marks Manage Inbox irreversible, and is the only skill that can send", async () => {
    expect(skillNamed(MANAGE_INBOX_SKILL).irreversible).toBe(true);

    expect(
      AgentServices.profile()
        .skills!.filter(({ irreversible }) => irreversible)
        .map(({ name }) => name),
    ).toEqual([MANAGE_INBOX_SKILL]);

    expect(await sourcesMatching(SEND_TOOLS, "agent/skills/")).toEqual([
      "agent/skills/manageInbox.ts",
    ]);
  });

  it("sends a saved draft by its draftId, after committing", async () => {
    const draftId = await gmailMailbox.adapter().createDraft(LUNCH);

    const answer = answerOf(
      await manage(
        `Send my draft ${draftId}`,
        sending({ toolName: "sendDraft", input: { draftId } }),
      ),
    );

    const [sent] = gmailMailbox.sent();

    expect(sent).toMatchObject(LUNCH);
    expect(gmailMailbox.drafts()).toEqual([]);
    expect(sentAtCommit).toEqual([0]);

    expect(answer).toMatchObject({
      text: expect.stringContaining(
        JSON.stringify({
          status: "sent",
          threadId: sent?.threadId,
          subject: LUNCH.subject,
          recipients: LUNCH.to,
        }),
      ),
    });
  });

  it("lists what it sent in emails.json, keeping the body of a draft it saved and then sent", async () => {
    const model = scriptedModel(
      () => toolCallStep({ toolName: "saveDraft", input: LUNCH }),
      (prompt) =>
        toolCallStep({
          toolName: "sendDraft",
          input: { draftId: /"draftId":"([^"]+)"/.exec(prompt)![1]! },
        }),
      () => answerStep("Sent"),
    );

    const artifacts = await manage("Ask Amy to lunch, and send it", model);
    const [sent] = gmailMailbox.sent();

    expect(JSON.parse(artifactText(artifacts, "emails.json"))).toEqual([
      {
        status: "sent",
        threadId: sent?.threadId,
        subject: LUNCH.subject,
        recipients: LUNCH.to,
        body: LUNCH.body,
      },
    ]);
  });

  it("sends a draft by the id of its message, as a search lists it", async () => {
    await gmailMailbox.adapter().createDraft(LUNCH);

    await manage(
      "Send my lunch draft",
      sending({
        toolName: "sendDraft",
        input: { draftId: gmailServer.drafts[0]!.message.id },
      }),
    );

    expect(gmailMailbox.sent()).toEqual([expect.objectContaining(LUNCH)]);
  });

  it("writes and sends a reply in its thread, with the headers that keep it there", async () => {
    const threadId = gmailMailbox.threadOf(
      await gmailMailbox.deliver(BUG_REPORT),
    );

    await manage(
      "Reply to Alice that we're looking into it, and send it",
      sending({ toolName: "sendEmail", input: { ...REPLY, threadId } }),
    );

    const [message] = gmailServer.sent;

    expect(message?.threadId).toBe(threadId);
    expect(message?.labelIds).toEqual(["SENT"]);
    expect(headerOf(message!.raw, "From")).toBe(OWN_ADDRESS);
    expect(headerOf(message!.raw, "To")).toBe("alice@example.com");
    expect(headerOf(message!.raw, "In-Reply-To")).toBe(BUG_REPORT.messageId);
    expect(gmailMailbox.drafts()).toEqual([]);
  });

  it("commits once for every email a task sends", async () => {
    const draftIds = [
      await gmailMailbox.adapter().createDraft(LUNCH),
      await gmailMailbox
        .adapter()
        .createDraft({ ...LUNCH, to: ["bob@example.com"] }),
    ];

    await manage(
      "Send both lunch drafts",
      sending(
        ...draftIds.map((draftId) => ({
          toolName: "sendDraft",
          input: { draftId },
        })),
      ),
    );

    expect(gmailMailbox.sent()).toHaveLength(2);
    expect(sentAtCommit).toEqual([0]);
  });

  it("refuses to the model what it can't send, committing and sending nothing", async () => {
    const received = await gmailMailbox.deliver(BUG_REPORT);

    const unaddressed = await gmailMailbox
      .adapter()
      .createDraft({ ...LUNCH, to: [] });

    const answer = answerOf(
      await manage(
        "Send these",
        sending(
          { toolName: "sendEmail", input: { ...LUNCH, to: [] } },
          { toolName: "sendEmail", input: { ...REPLY, threadId: "no-thread" } },
          { toolName: "sendDraft", input: { draftId: received } },
          { toolName: "sendDraft", input: { draftId: unaddressed } },
        ),
      ),
    );

    for (const refusal of [
      "Refused: A new email needs at least one recipient",
      "no email to reply to",
      "no draft with the id",
      `Refused: The draft ${unaddressed} has no recipients`,
    ]) {
      expect(answer).toMatchObject({ text: expect.stringContaining(refusal) });
    }

    expect(sentAtCommit).toEqual([]);
    expect(gmailMailbox.sent()).toEqual([]);
    expect(gmailMailbox.drafts()).toHaveLength(1);
  });

  it("sends nothing when the relay refuses the commit, leaving the email in the drafts", async () => {
    commitRefusal = new Error("The relay refused the commit");

    const answer = answerOf(
      await manage(
        "Send Amy a lunch invite",
        sending({ toolName: "sendEmail", input: LUNCH }),
      ),
    );

    expect(answer).toMatchObject({
      text: expect.stringContaining("The relay refused the commit"),
    });

    expect(gmailMailbox.sent()).toEqual([]);
    expect(gmailMailbox.drafts()).toEqual([expect.objectContaining(LUNCH)]);
  });

  it(`sends at most ${MAX_SENT_PER_TASK} emails in a task, even side by side`, async () => {
    const draftIds = await Promise.all(
      Array.from({ length: MAX_SENT_PER_TASK + 1 }, async (_, index) =>
        gmailMailbox
          .adapter()
          .createDraft({ ...LUNCH, to: [`guest${index}@example.com`] }),
      ),
    );

    const answer = answerOf(
      await manage(
        "Send every lunch draft",
        sending(
          ...draftIds.map((draftId) => ({
            toolName: "sendDraft",
            input: { draftId },
          })),
        ),
      ),
    );

    expect(gmailMailbox.sent()).toHaveLength(MAX_SENT_PER_TASK);
    expect(gmailMailbox.drafts()).toHaveLength(1);

    expect(answer).toMatchObject({
      text: expect.stringContaining(
        `Refused: A task sends at most ${MAX_SENT_PER_TASK} emails`,
      ),
    });
  });

  it("sends only through the adapters, which only the send tools reach", async () => {
    expect(await sourcesMatching(SENDING_CODE)).toEqual([
      "mail/adapters/gmail.ts",
      "mail/adapters/outlook.ts",
    ]);

    expect(await sourcesMatching(SENDING_CALLS)).toEqual([
      "assistant/tools/mail.ts",
      "compose/services.ts",
    ]);
  });
});
