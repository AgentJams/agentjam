import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CursorExpiredError,
  draftMessageId,
  parseIncomingEmail,
} from "../src/autoDraft/utils.js";
import { OutlookAdapter } from "../src/mail/adapters/outlook.js";
import { OutlookMailboxSource } from "../src/mail/adapters/outlookMailboxSource.js";
import { OUTLOOK_DRAFT_KEY_PROPERTY } from "../src/mail/constants.js";
import { OWN_ADDRESS } from "./fakes.js";
import { FOLDER_IDS, graphServer } from "./graphFakes.js";

const BUG_REPORT = {
  from: "Alice <alice@example.com>",
  subject: "Checkout is broken",
  text: "Clicking Pay does nothing since this morning.",
  messageId: "<bug-1@example.com>",
};

const emailOf = (index: number) => ({
  ...BUG_REPORT,
  messageId: `<bug-${index}@example.com>`,
});

let adapter: OutlookAdapter;
let source: OutlookMailboxSource;

beforeAll(async () => {
  await graphServer.start();
});

afterAll(async () => {
  await graphServer.stop();
});

beforeEach(() => {
  graphServer.reset();
  adapter = new OutlookAdapter("microsoft-test-token", graphServer.rootUrl);

  source = new OutlookMailboxSource(
    "microsoft-test-token",
    graphServer.rootUrl,
  );
});

describe("OutlookAdapter", () => {
  it("lists the account's sign-in address and its SMTP aliases", async () => {
    await expect(adapter.getAccountAddresses()).resolves.toEqual({
      primary: OWN_ADDRESS,
      all: [OWN_ADDRESS, "alias@example.com"],
    });
  });

  it("reads a conversation's messages oldest first, across pages", async () => {
    const conversationId = "conv-checkout";

    for (const [index, receivedAt] of [
      new Date("2026-11-03T10:00:00Z"),
      new Date("2026-11-01T10:00:00Z"),
      new Date("2026-11-02T10:00:00Z"),
    ].entries()) {
      await graphServer.deliver(emailOf(index), { conversationId, receivedAt });
    }

    const thread = await adapter.getThread(conversationId);

    expect(thread.messages.map(({ date }) => date)).toEqual([
      "2026-11-01T10:00:00.000Z",
      "2026-11-02T10:00:00.000Z",
      "2026-11-03T10:00:00.000Z",
    ]);

    expect(thread.messages[0]).toMatchObject({
      threadId: conversationId,
      from: "Alice <alice@example.com>",
      subject: BUG_REPORT.subject,
      body: expect.stringContaining("Clicking Pay"),
    });
  });

  it("labels a thread with categories, adding new ones to the mailbox's list", async () => {
    const { conversationId } = await graphServer.deliver(emailOf(1), {
      categories: ["Bugs"],
    });

    graphServer.categories.push({ displayName: "Bugs", color: "preset1" });

    await adapter.addLabels(conversationId, ["bugs", "Urgent"]);

    expect(graphServer.conversation(conversationId)[0]?.categories).toEqual([
      "Bugs",
      "Urgent",
    ]);

    await expect(adapter.listLabels()).resolves.toEqual(["Bugs", "Urgent"]);
  });

  it("removes categories from a thread, refusing one the mailbox doesn't have", async () => {
    const { conversationId } = await graphServer.deliver(emailOf(1), {
      categories: ["Bugs", "Urgent"],
    });

    graphServer.categories.push(
      { displayName: "Bugs", color: "preset1" },
      { displayName: "Urgent", color: "preset2" },
    );

    await adapter.removeLabels(conversationId, ["urgent"]);

    expect(graphServer.conversation(conversationId)[0]?.categories).toEqual([
      "Bugs",
    ]);

    await expect(
      adapter.removeLabels(conversationId, ["Missing"]),
    ).rejects.toThrow('No label named "Missing" exists in the mailbox');
  });

  it("labels the message with a Message-ID, and reports one the mailbox doesn't have", async () => {
    await graphServer.deliver(emailOf(1));

    await expect(
      adapter.labelMessage("bug-1@example.com", ["Bugs"]),
    ).resolves.toBe(true);

    await expect(
      adapter.labelMessage("<missing@example.com>", ["Bugs"]),
    ).resolves.toBe(false);

    expect(graphServer.messages[0]?.categories).toEqual(["Bugs"]);
  });

  it("archives only the thread's inbox messages, and trashes the whole thread", async () => {
    const conversationId = "conv-checkout";
    const received = await graphServer.deliver(emailOf(1), { conversationId });

    const sent = await graphServer.deliver(emailOf(2), {
      conversationId,
      folder: "sentitems",
    });

    await adapter.archiveThread(conversationId);

    expect(received.parentFolderId).toBe(FOLDER_IDS.archive);
    expect(sent.parentFolderId).toBe(FOLDER_IDS.sentitems);

    await adapter.trashThread(conversationId);

    expect(
      graphServer
        .conversation(conversationId)
        .map(({ parentFolderId }) => parentFolderId),
    ).toEqual([FOLDER_IDS.deleteditems, FOLDER_IDS.deleteditems]);
  });

  it("marks a thread read or unread in one batch, changing only the messages that differ", async () => {
    const conversationId = "conv-checkout";
    const unread = await graphServer.deliver(emailOf(1), { conversationId });
    const read = await graphServer.deliver(emailOf(2), { conversationId });
    read.isRead = true;

    await adapter.markThreadRead(conversationId, true);

    expect(unread.isRead).toBe(true);

    expect(
      graphServer.requests
        .filter(({ path }) => path === "/$batch")
        .map(({ body }) => body.requests!.length),
    ).toEqual([1]);

    await adapter.markThreadRead(conversationId, false);

    expect([unread.isRead, read.isRead]).toEqual([false, false]);
  });
});

describe("OutlookMailboxSource", () => {
  it("lists the inbox's emails received since a time, with a delta link to read later changes from", async () => {
    await graphServer.deliver(emailOf(1), {
      receivedAt: new Date("2026-11-01T00:00:00Z"),
    });

    const recent = [];

    for (const index of [2, 3, 4]) {
      recent.push(
        await graphServer.deliver(emailOf(index), {
          receivedAt: new Date(`2026-11-0${index}T00:00:00Z`),
        }),
      );
    }

    const { emails, cursor } = await source.resync(
      new Date("2026-11-02T00:00:00Z"),
    );

    expect(emails).toEqual(
      recent.map(({ id, receivedDateTime }) => ({
        id,
        receivedAt: new Date(receivedDateTime),
        from: ["alice@example.com"],
        isDraft: false,
      })),
    );

    expect(new URL(cursor).searchParams.get("$deltatoken")).toBe("4");
  });

  it("lists only the emails created in the inbox after a delta link, across pages", async () => {
    await graphServer.deliver(emailOf(1));
    const { cursor } = await source.resync(new Date(0));
    const added = [];

    for (const index of [2, 3, 4]) {
      added.push(await graphServer.deliver(emailOf(index)));
    }

    await graphServer.deliver(emailOf(5), { folder: "sentitems" });

    const changes = await source.changesSince(cursor);

    expect(changes.emails.map(({ id }) => id)).toEqual(
      added.map(({ id }) => id),
    );

    expect(new URL(changes.cursor).searchParams.get("$deltatoken")).toBe("5");

    await expect(source.changesSince(changes.cursor)).resolves.toEqual({
      emails: [],
      cursor: changes.cursor,
    });
  });

  it("reports a delta link Graph no longer keeps as an expired cursor", async () => {
    const { cursor } = await source.resync(new Date(0));
    graphServer.expireDeltas();

    await expect(source.changesSince(cursor)).rejects.toBeInstanceOf(
      CursorExpiredError,
    );
  });

  it("reads an email's raw message", async () => {
    const { id } = await graphServer.deliver(emailOf(1));

    const email = await parseIncomingEmail(await source.fetchRaw(id));

    expect(email).toMatchObject({
      messageId: "<bug-1@example.com>",
      subject: BUG_REPORT.subject,
    });
  });

  it("saves one reply draft in the email's conversation, keyed by its Message-ID", async () => {
    const received = await graphServer.deliver(emailOf(1));
    const email = await parseIncomingEmail(await source.fetchRaw(received.id));

    const draftKey = draftMessageId(
      { provider: "outlook", emailAddress: OWN_ADDRESS },
      "<bug-1@example.com>",
    );

    const target = { id: received.id, email };

    const created = await source.createDraftOnce(
      draftKey,
      target,
      async () => "On it.",
    );

    const again = await source.createDraftOnce(draftKey, target, async () => {
      throw new Error("The draft already exists, so no body is written");
    });

    expect([created, again]).toEqual([true, false]);

    expect(graphServer.drafts).toEqual([
      expect.objectContaining({
        conversationId: received.conversationId,
        properties: { [OUTLOOK_DRAFT_KEY_PROPERTY]: draftKey },
        body: "On it.",
      }),
    ]);
  });
});
