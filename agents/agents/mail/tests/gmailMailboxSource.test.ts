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
  CursorExpiredError,
  draftMessageId,
  parseIncomingEmail,
} from "../src/autoDraft/utils.js";
import { GmailMailboxSource } from "../src/mail/adapters/gmailMailboxSource.js";
import { gmailServer, OWN_ADDRESS } from "./fakes.js";

const BUG_REPORT = {
  from: "Alice <Alice@Example.com>",
  subject: "Checkout is broken",
  text: "Clicking Pay does nothing since this morning.",
  messageId: "<bug-1@example.com>",
};

const emailOf = (index: number) => ({
  ...BUG_REPORT,
  messageId: `<bug-${index}@example.com>`,
});

let source: GmailMailboxSource;

beforeAll(async () => {
  await gmailServer.start();
});

afterAll(async () => {
  await gmailServer.stop();
});

beforeEach(() => {
  gmailServer.reset();

  source = new GmailMailboxSource(
    "google-test-token",
    OWN_ADDRESS,
    gmailServer.rootUrl,
  );
});

describe("GmailMailboxSource changes", () => {
  it("lists the messages added to the inbox since a history id, across pages", async () => {
    const cursor = gmailServer.currentHistoryId;
    const delivered = [];

    for (const index of [1, 2, 3]) {
      delivered.push(await gmailServer.deliver(emailOf(index)));
    }

    await gmailServer.deliver(emailOf(4), { labelIds: ["SENT"] });

    const changes = await source.changesSince(cursor);

    expect(changes.cursor).toBe(gmailServer.currentHistoryId);

    expect(changes.emails).toEqual(
      delivered.map(({ id, internalDate }) => ({
        id,
        receivedAt: new Date(internalDate),
        from: ["alice@example.com"],
        isDraft: false,
      })),
    );

    const historyRequests = gmailServer.requests.filter(
      ({ path }) => path === "/history",
    );

    expect(historyRequests).toHaveLength(2);
    expect(historyRequests[0]?.query.get("labelId")).toBe("INBOX");
    expect(historyRequests[0]?.query.get("historyTypes")).toBe("messageAdded");
    expect(historyRequests[0]?.query.get("startHistoryId")).toBe(cursor);
  });

  it("returns the mailbox's current history id when nothing was added", async () => {
    const cursor = gmailServer.currentHistoryId;

    expect(await source.changesSince(cursor)).toEqual({
      emails: [],
      cursor,
    });
  });

  it("throws CursorExpiredError once Gmail forgot the history id", async () => {
    const cursor = gmailServer.currentHistoryId;

    await gmailServer.deliver(BUG_REPORT);
    gmailServer.expireHistory();

    await expect(source.changesSince(cursor)).rejects.toBeInstanceOf(
      CursorExpiredError,
    );
  });
});

describe("GmailMailboxSource resync", () => {
  it("lists inbox emails received after a time, with a history id taken before listing", async () => {
    const now = Date.now();

    await gmailServer.deliver(emailOf(1), {
      receivedAt: new Date(now - 60 * 60_000),
    });

    const recent = [
      await gmailServer.deliver(emailOf(2), {
        receivedAt: new Date(now - 5 * 60_000),
      }),
      await gmailServer.deliver(emailOf(3)),
      await gmailServer.deliver(emailOf(4)),
    ];

    const changes = await source.resync(new Date(now - 10 * 60_000));

    expect(changes.cursor).toBe(gmailServer.currentHistoryId);

    expect(changes.emails.map(({ id }) => id).toSorted()).toEqual(
      recent.map(({ id }) => id).toSorted(),
    );

    const listRequest = gmailServer.requests.find(
      ({ path }) => path === "/messages",
    );

    expect(listRequest?.query.get("q")).toBe(
      `in:inbox after:${Math.floor((now - 10 * 60_000) / 1000)}`,
    );

    expect(gmailServer.requests[0]?.path).toBe("/profile");
  });
});

describe("GmailMailboxSource messages", () => {
  it("reads an email's raw message, which parses like any other", async () => {
    const { id } = await gmailServer.deliver(BUG_REPORT);

    const email = await parseIncomingEmail(await source.fetchRaw(id));

    expect(email).toMatchObject({
      messageId: BUG_REPORT.messageId,
      from: '"Alice" <Alice@example.com>',
      subject: BUG_REPORT.subject,
      text: `${BUG_REPORT.text}\n`,
    });
  });

  it("creates one reply draft per key, in the answered email's thread", async () => {
    const delivered = await gmailServer.deliver(BUG_REPORT);
    const email = await parseIncomingEmail(await source.fetchRaw(delivered.id));

    const draftKey = draftMessageId(
      { provider: "gmail", emailAddress: OWN_ADDRESS },
      BUG_REPORT.messageId,
    );

    const writeBody = vi.fn(async () => "Thanks, I'll take a look.");

    const first = await source.createDraftOnce(
      draftKey,
      { id: delivered.id, email },
      writeBody,
    );

    const second = await source.createDraftOnce(
      draftKey,
      { id: delivered.id, email },
      writeBody,
    );

    expect([first, second]).toEqual([true, false]);
    expect(writeBody).toHaveBeenCalledTimes(1);
    expect(gmailServer.drafts).toHaveLength(1);

    const [{ message }] = gmailServer.drafts as [
      (typeof gmailServer.drafts)[number],
    ];

    const draft = message.raw.toString();

    expect(message.threadId).toBe(delivered.threadId);
    expect(message.labelIds).toEqual(["DRAFT"]);
    expect(draft).toContain(`Message-ID: ${draftKey}`);
    expect(draft).toContain(`In-Reply-To: ${BUG_REPORT.messageId}`);
    expect(draft).toContain("Thanks, I'll take a look.");
  });

  it("never lists its own drafts as new inbox emails", async () => {
    const delivered = await gmailServer.deliver(BUG_REPORT);
    const cursor = gmailServer.currentHistoryId;
    const email = await parseIncomingEmail(await source.fetchRaw(delivered.id));

    await source.createDraftOnce(
      "<draft-1@drafts.agentjam.com>",
      { id: delivered.id, email },
      async () => "Thanks!",
    );

    expect((await source.changesSince(cursor)).emails).toEqual([]);
  });
});
