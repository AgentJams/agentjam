import { useMemoryMongo } from "@agentjam/lib-testing";
import type {
  DispatchedEvent,
  IncomingTask,
  TriggerContext,
  TriggerSchedule,
} from "@agentjam/sdk";
import { MockLanguageModelV4 } from "ai/test";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { autoDraftTools } from "../src/assistant/tools/autoDraft.js";
import { ClaimCommands, WatchCommands } from "../src/autoDraft/commands.js";
import { RESYNC_SLACK_MS } from "../src/autoDraft/constants.js";
import { EmailClaimModel, MailboxWatchModel } from "../src/autoDraft/models.js";
import type {
  AutoDraftRule,
  EventSubscription,
  Mailbox,
  WatchSnapshot,
} from "../src/autoDraft/types.js";
import { draftMessageId } from "../src/autoDraft/utils.js";
import { MailboxWatcher } from "../src/autoDraft/watcher.js";
import { database } from "../src/database/models.js";
import { EventServices } from "../src/events/services.js";
import type { EmailReceivedConfig } from "../src/events/types.js";
import type { MailAdapter } from "../src/mail/types.js";
import {
  awaitingHolders,
  fakeEmailConnection,
  GMAIL_CREDENTIALS,
  holderKey,
  mailbox,
  OUTLOOK_CREDENTIALS,
  OWN_ADDRESS,
  releasedHolders,
} from "./fakes.js";

const mocks = vi.hoisted(() => ({
  writeReply: vi.fn(
    async (_model: unknown, _email: unknown, _instructions: string) =>
      "Thanks, I'll take a look.",
  ),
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

vi.mock("../src/autoDraft/services.js", () => ({
  AutoDraftServices: {
    shouldDraftReply: async () => true,
    writeReply: mocks.writeReply,
  },
}));

vi.mock("../src/mail/commands.js", async () => {
  const fakes = await import("./fakes.js");

  return {
    createMailAdapter: () => ({
      getAccountAddresses: async () => ({
        primary: "me@example.com",
        all: ["me@example.com", "me@alias.example.com"],
      }),
    }),
    createMailboxSource: () => fakes.mailbox,
  };
});

const MAILBOX: Mailbox = { provider: "gmail", emailAddress: OWN_ADDRESS };

const BUG_REPORT = {
  from: "alice@example.com",
  subject: "Checkout is broken",
  text: "Clicking Pay does nothing since this morning.",
  messageId: "<bug-1@example.com>",
};

const RULE: AutoDraftRule = {
  ruleId: "rule-1",
  principal: "human@example.com",
  requester: "agentjam-chat",
  grantId: "auto-draft:human@example.com:gmail:me@example.com",
  filter: "Bug reports",
  instructions: "Thank them and say we're looking into it",
};

const subscription = (
  scheduleId: string,
  since = new Date(),
  principal = "human@example.com",
): EventSubscription => ({
  scheduleId,
  principal,
  requester: "agentjam-chat",
  since,
});

let dispatched: DispatchedEvent[];
let watchers: MailboxWatcher[];

const replyModel = new MockLanguageModelV4({ modelId: "gpt-6-luna" });

const dispatch = async (event: DispatchedEvent) => {
  dispatched.push(event);
};

const startWatcher = async (watch: WatchSnapshot) => {
  const claimed = await WatchCommands.claim(watch, "instance-1");
  const onEnd = vi.fn();
  const watcher = new MailboxWatcher(claimed!, dispatch, replyModel, onEnd);

  watchers.push(watcher);
  watcher.start();

  return { watcher, onEnd, claimed: claimed! };
};

const storedWatch = () => WatchCommands.findMailbox(MAILBOX);

const firstPoll = () =>
  vi.waitFor(async () => expect((await storedWatch())?.cursor).toBeTruthy());

const claimOf = (emailKey: string) =>
  EmailClaimModel.findOne({ emailKey }).lean();

const handled = (emailKey: string) =>
  vi.waitFor(async () =>
    expect((await claimOf(emailKey))?.handledAt).toBeInstanceOf(Date),
  );

const subscribe = async (...scheduleIds: string[]) => {
  let watch: WatchSnapshot | undefined;

  for (const scheduleId of scheduleIds) {
    watch = await WatchCommands.addSubscription(
      MAILBOX,
      [OWN_ADDRESS],
      subscription(scheduleId),
    );
  }

  return watch!;
};

useMemoryMongo(database);

beforeEach(async () => {
  await Promise.all([
    MailboxWatchModel.deleteMany({}),
    EmailClaimModel.deleteMany({}),
  ]);

  mailbox.reset();
  releasedHolders.clear();
  awaitingHolders.clear();
  mocks.writeReply.mockClear();
  dispatched = [];
  watchers = [];
});

afterEach(async () => {
  await Promise.all(watchers.map((watcher) => watcher.stop()));
});

describe("MailboxWatcher events", () => {
  it("dispatches each new email to every subscribed schedule under its own event key", async () => {
    const watch = await subscribe("schedule-a", "schedule-b");

    await startWatcher(watch);
    await firstPoll();

    const email = await mailbox.deliver(BUG_REPORT);

    await vi.waitFor(() => expect(dispatched).toHaveLength(2));

    expect(dispatched.map(({ eventKeys }) => eventKeys)).toEqual([
      ["email_received:schedule-a"],
      ["email_received:schedule-b"],
    ]);

    expect(dispatched[0]).toMatchObject({
      id: BUG_REPORT.messageId,
      summary: `Email from ${BUG_REPORT.from}: ${BUG_REPORT.subject}`,
      data: {
        messageId: BUG_REPORT.messageId,
        from: BUG_REPORT.from,
        to: OWN_ADDRESS,
        subject: BUG_REPORT.subject,
        bodyText: `${BUG_REPORT.text}\n`,
      },
    });

    await handled(email.id);

    expect(mailbox.drafts.size).toBe(0);
  });

  it("identifies an email without a Message-ID by its provider message id", async () => {
    const watch = await subscribe("schedule-a");

    await startWatcher(watch);
    await firstPoll();

    const email = mailbox.deliverRaw(
      `From: ${BUG_REPORT.from}\r\nSubject: ${BUG_REPORT.subject}\r\n\r\n${BUG_REPORT.text}\r\n`,
      BUG_REPORT.from,
    );

    await vi.waitFor(() => expect(dispatched).toHaveLength(1));

    expect(dispatched[0]).toMatchObject({
      id: email.id,
      data: { messageId: email.id },
    });
  });

  it("still drafts replies for auto-draft rules on a watch that also serves schedules", async () => {
    await WatchCommands.addRule(MAILBOX, [OWN_ADDRESS], RULE);

    const watch = await subscribe("schedule-a");

    await startWatcher(watch);
    await mailbox.deliver(BUG_REPORT);

    await vi.waitFor(() => expect(mailbox.drafts.size).toBe(1));

    expect(dispatched).toHaveLength(1);

    expect([...mailbox.drafts.values()][0]?.toString()).toContain(
      `In-Reply-To: ${BUG_REPORT.messageId}`,
    );
  });

  it("dispatches nothing once another instance claimed the watch", async () => {
    const watch = await subscribe("schedule-a");
    const { onEnd } = await startWatcher(watch);

    await firstPoll();

    await MailboxWatchModel.updateOne(
      { _id: watch.id },
      { $inc: { fencingToken: 1 } },
    );

    const email = await mailbox.deliver(BUG_REPORT);

    await vi.waitFor(() => expect(onEnd).toHaveBeenCalled());

    expect(dispatched).toHaveLength(0);
    expect((await claimOf(email.id))?.handledAt ?? null).toBeNull();
  });

  it("checks the fence right before dispatching, after the email was claimed", async () => {
    const watch = await subscribe("schedule-a");
    const { onEnd, claimed } = await startWatcher(watch);

    await firstPoll();

    vi.spyOn(fakeEmailConnection, "account").mockImplementationOnce(
      async () => {
        await MailboxWatchModel.updateOne(
          { _id: watch.id },
          { $inc: { fencingToken: 1 } },
        );

        return undefined;
      },
    );

    const email = await mailbox.deliver(BUG_REPORT);

    await vi.waitFor(() => expect(onEnd).toHaveBeenCalled());

    expect(await claimOf(email.id)).toMatchObject({
      fencingToken: claimed.fencingToken,
      handledAt: null,
    });

    expect(dispatched).toHaveLength(0);
  });

  it("drops the subscriptions of ended schedules, and ends the watch once none remain", async () => {
    const watch = await subscribe("schedule-a", "schedule-b");
    const { onEnd } = await startWatcher(watch);

    await firstPoll();

    releasedHolders.add(
      holderKey({ requester: "agentjam-chat", id: "schedule-a" }),
    );

    await mailbox.deliver(BUG_REPORT);

    await vi.waitFor(() => expect(dispatched).toHaveLength(1));

    expect(dispatched[0]?.eventKeys).toEqual(["email_received:schedule-b"]);

    expect((await storedWatch())?.subscriptions).toMatchObject([
      { scheduleId: "schedule-b" },
    ]);

    releasedHolders.add(
      holderKey({ requester: "agentjam-chat", id: "schedule-b" }),
    );

    await vi.waitFor(() => expect(onEnd).toHaveBeenCalled());

    expect(dispatched).toHaveLength(1);
    expect(await storedWatch()).toBeUndefined();
  });

  it("skips emails that arrived before a schedule subscribed", async () => {
    const watch = await WatchCommands.addSubscription(
      MAILBOX,
      [OWN_ADDRESS],
      subscription("schedule-a", new Date(Date.now() + 10 * 60_000)),
    );

    await startWatcher(watch);

    const email = await mailbox.deliver(BUG_REPORT);

    await handled(email.id);

    expect(dispatched).toHaveLength(0);
  });

  it("never claims drafts or emails sent from the mailbox's own addresses", async () => {
    const watch = await subscribe("schedule-a");

    await startWatcher(watch);

    const sent = await mailbox.deliver({ ...BUG_REPORT, from: OWN_ADDRESS });

    const draft = await mailbox.deliver(
      { ...BUG_REPORT, messageId: "<draft@example.com>" },
      { isDraft: true },
    );

    const received = await mailbox.deliver({
      ...BUG_REPORT,
      messageId: "<bug-2@example.com>",
    });

    await handled(received.id);

    expect(await claimOf(sent.id)).toBeNull();
    expect(await claimOf(draft.id)).toBeNull();
    expect(dispatched.map(({ id }) => id)).toEqual(["<bug-2@example.com>"]);
  });
});

describe("Email claims", () => {
  it("let a newer fence take over an unhandled claim, and refuse stale or handled ones", async () => {
    const receivedAt = new Date();

    const claim = (fencingToken: number) =>
      ClaimCommands.claim("watch-1", "m1", fencingToken, receivedAt);

    expect(await claim(1)).toBe(true);
    expect(await claim(1)).toBe(false);
    expect(await claim(0)).toBe(false);
    expect(await claim(2)).toBe(true);
    expect(await ClaimCommands.markHandled("watch-1", "m1", 1)).toBe(false);
    expect(await ClaimCommands.markHandled("watch-1", "m1", 2)).toBe(true);
    expect(await claim(3)).toBe(false);

    expect(await claimOf("m1")).toMatchObject({
      fencingToken: 2,
      receivedAt,
      handledAt: expect.any(Date),
    });
  });

  it("keep a watcher from handling an email that a newer owner of the watch claimed", async () => {
    const watch = await subscribe("schedule-a");

    await startWatcher(watch);
    await firstPoll();

    const email = await mailbox.deliver(BUG_REPORT);

    await ClaimCommands.claim(watch.id, email.id, 99, email.receivedAt);

    await sleep(100);

    expect(dispatched).toHaveLength(0);

    expect(await claimOf(email.id)).toMatchObject({
      fencingToken: 99,
      handledAt: null,
    });
  });

  it("are retried on start when they were never handled in the last week", async () => {
    const watch = await subscribe("schedule-a");
    const unhandled = await mailbox.deliver(BUG_REPORT);

    const expired = await mailbox.deliver({
      ...BUG_REPORT,
      messageId: "<bug-0@example.com>",
    });

    await WatchCommands.advanceCursor(watch.id, watch.fencingToken, {
      cursor: mailbox.cursor,
      syncedThrough: new Date(),
    });

    await ClaimCommands.claim(
      watch.id,
      unhandled.id,
      watch.fencingToken,
      unhandled.receivedAt,
    );

    await EmailClaimModel.create({
      watchId: watch.id,
      emailKey: expired.id,
      fencingToken: watch.fencingToken,
      claimedAt: new Date(Date.now() - 8 * 24 * 60 * 60_000),
      receivedAt: expired.receivedAt,
      handledAt: null,
    });

    const { claimed } = await startWatcher(watch);

    await handled(unhandled.id);

    expect(dispatched.map(({ id }) => id)).toEqual([BUG_REPORT.messageId]);

    expect(await claimOf(unhandled.id)).toMatchObject({
      fencingToken: claimed.fencingToken,
    });

    expect(await claimOf(expired.id)).toMatchObject({ handledAt: null });
  });
});

describe("MailboxWatcher cursors", () => {
  it("lists the emails received since the watch started on its first poll", async () => {
    const watch = await subscribe("schedule-a");
    const resync = vi.spyOn(mailbox, "resync");

    await mailbox.deliver(BUG_REPORT);
    await startWatcher(watch);

    await vi.waitFor(() => expect(dispatched).toHaveLength(1));

    expect(resync).toHaveBeenCalledWith(
      new Date(watch.syncedThrough.getTime() - RESYNC_SLACK_MS),
    );
  });

  it("resyncs from where it had synced through once the provider forgot its cursor", async () => {
    const watch = await subscribe("schedule-a");
    const before = await mailbox.deliver(BUG_REPORT);

    await startWatcher(watch);
    await handled(before.id);

    const resync = vi.spyOn(mailbox, "resync");
    const syncedThrough = (await storedWatch())!.syncedThrough;

    mailbox.expireCursors();

    const after = await mailbox.deliver({
      ...BUG_REPORT,
      messageId: "<bug-2@example.com>",
    });

    await handled(after.id);

    expect(dispatched.map(({ id }) => id)).toEqual([
      BUG_REPORT.messageId,
      "<bug-2@example.com>",
    ]);

    const [since] = resync.mock.calls[0]!;

    expect(since.getTime()).toBeGreaterThanOrEqual(
      syncedThrough.getTime() - RESYNC_SLACK_MS,
    );

    expect(since.getTime()).toBeLessThanOrEqual(Date.now() - RESYNC_SLACK_MS);
    expect((await storedWatch())?.cursor).toBe(mailbox.cursor);
  });
});

describe("MailboxWatcher revocation", () => {
  it("removes a principal's rules and subscriptions once they revoke access, ending a watch with nothing left", async () => {
    await WatchCommands.addRule(MAILBOX, [OWN_ADDRESS], RULE);

    const watch = await subscribe("schedule-a");

    releasedHolders.add(
      holderKey({ requester: RULE.requester, id: RULE.grantId }),
    );

    const { onEnd } = await startWatcher(watch);

    await vi.waitFor(() => expect(onEnd).toHaveBeenCalled());

    expect(await storedWatch()).toBeUndefined();
  });

  it("keeps watching with another principal's grant after one revokes access", async () => {
    await WatchCommands.addRule(MAILBOX, [OWN_ADDRESS], RULE);

    const watch = await WatchCommands.addSubscription(
      MAILBOX,
      [OWN_ADDRESS],
      subscription("schedule-b", new Date(), "other@example.com"),
    );

    releasedHolders.add(
      holderKey({ requester: RULE.requester, id: RULE.grantId }),
    );

    await startWatcher(watch);
    await mailbox.deliver(BUG_REPORT);

    await vi.waitFor(() => expect(dispatched).toHaveLength(1));

    expect(dispatched[0]?.eventKeys).toEqual(["email_received:schedule-b"]);

    expect(await storedWatch()).toMatchObject({
      rules: [],
      subscriptions: [{ scheduleId: "schedule-b" }],
    });

    expect(mailbox.drafts.size).toBe(0);
  });
});

describe("MailboxWatcher lost access", () => {
  it("skips its rounds quietly while every holder waits on its human, keeping them, then goes on once they connect again", async () => {
    const warn = vi.spyOn(console, "warn");
    const watch = await subscribe("schedule-a");

    awaitingHolders.add(
      holderKey({ requester: "agentjam-chat", id: "schedule-a" }),
    );

    await startWatcher(watch);
    await mailbox.deliver(BUG_REPORT);
    await sleep(100);

    expect(dispatched).toHaveLength(0);
    expect(warn).not.toHaveBeenCalled();

    expect((await storedWatch())?.subscriptions).toMatchObject([
      { scheduleId: "schedule-a" },
    ]);

    awaitingHolders.clear();

    await vi.waitFor(() => expect(dispatched).toHaveLength(1));
  });

  it("polls with another principal's grant while one waits on its human, dispatching nothing to the schedule paused on it", async () => {
    await subscribe("schedule-a");

    const watch = await WatchCommands.addSubscription(
      MAILBOX,
      [OWN_ADDRESS],
      subscription("schedule-b", new Date(), "other@example.com"),
    );

    awaitingHolders.add(
      holderKey({ requester: "agentjam-chat", id: "schedule-a" }),
    );

    await startWatcher(watch);
    await mailbox.deliver(BUG_REPORT);

    await vi.waitFor(() => expect(dispatched).toHaveLength(1));

    expect(dispatched[0]?.eventKeys).toEqual(["email_received:schedule-b"]);

    expect((await storedWatch())?.subscriptions).toMatchObject([
      { scheduleId: "schedule-a" },
      { scheduleId: "schedule-b" },
    ]);
  });
});

describe("MailboxWatcher drafts", () => {
  it("never drafts a second reply for an email that already has one", async () => {
    const watch = await WatchCommands.addRule(MAILBOX, [OWN_ADDRESS], RULE);
    const draftKey = draftMessageId(MAILBOX, BUG_REPORT.messageId);

    mailbox.drafts.set(draftKey, Buffer.from("An earlier draft"));

    await startWatcher(watch);

    const email = await mailbox.deliver(BUG_REPORT);

    await handled(email.id);

    expect(mocks.writeReply).not.toHaveBeenCalled();
    expect([...mailbox.drafts.keys()]).toEqual([draftKey]);
  });

  it("drafts the reply to a retried email only once", async () => {
    const watch = await WatchCommands.addRule(MAILBOX, [OWN_ADDRESS], RULE);
    const email = await mailbox.deliver(BUG_REPORT);
    const first = await startWatcher(watch);

    await handled(email.id);
    await first.watcher.stop();

    await EmailClaimModel.updateOne(
      { emailKey: email.id },
      { $set: { handledAt: null } },
    );

    await WatchCommands.release(first.claimed);

    await startWatcher((await storedWatch())!);

    await vi.waitFor(async () =>
      expect((await claimOf(email.id))?.fencingToken).toBe(
        first.claimed.fencingToken + 1,
      ),
    );

    await handled(email.id);

    expect(mocks.writeReply).toHaveBeenCalledTimes(1);
    expect(mocks.writeReply.mock.calls[0]?.[0]).toBe(replyModel);
    expect(mailbox.drafts.size).toBe(1);
  });
});

describe("Mailbox watches", () => {
  it("reads and removes watches stored before subscriptions existed", async () => {
    await MailboxWatchModel.collection.insertOne({
      ...MAILBOX,
      ownAddresses: [OWN_ADDRESS],
      rules: [RULE],
      watchingSince: new Date(),
      cursor: null,
      syncedThrough: new Date(),
      owner: null,
      fencingToken: 0,
      leaseExpiresAt: new Date(0),
    });

    expect((await storedWatch())?.subscriptions).toEqual([]);

    await WatchCommands.removeRules(MAILBOX, "human@example.com");

    expect(await storedWatch()).toBeUndefined();
  });

  it("keeps a watch with subscriptions after its last rule is removed", async () => {
    await subscribe("schedule-a");
    await WatchCommands.addRule(MAILBOX, [OWN_ADDRESS], RULE);

    await WatchCommands.removeRules(MAILBOX, "human@example.com");

    expect(await storedWatch()).toMatchObject({
      rules: [],
      subscriptions: [{ scheduleId: "schedule-a" }],
    });
  });
});

describe("email_received trigger", () => {
  const SCHEDULE: TriggerSchedule<EmailReceivedConfig> = {
    id: "schedule-1",
    from: "agentjam-chat",
    principal: "human@example.com",
    text: "Categorize my new emails",
    skill: "Categorize Emails",
    trigger: "email_received",
    config: {},
  };

  const context: TriggerContext = {
    fire: async () => undefined,
    credentials: vi.fn().mockResolvedValue(GMAIL_CREDENTIALS),
    account: async () => undefined,
    connectionFetch: () => fetch,
    connectionConfig: async () => ({}),
  };

  it("subscribes the schedule to its mailbox once, however often it activates", async () => {
    const first = await EventServices.watchEmails(SCHEDULE, context);
    const since = (await storedWatch())?.subscriptions[0]?.since;

    await sleep(5);

    const second = await EventServices.watchEmails(SCHEDULE, context);
    const watch = await storedWatch();

    expect(first).toEqual({ eventKeys: ["email_received:schedule-1"] });
    expect(second).toEqual(first);

    expect(watch?.ownAddresses).toEqual([
      "me@example.com",
      "me@alias.example.com",
    ]);

    expect(watch?.subscriptions).toEqual([
      {
        scheduleId: "schedule-1",
        principal: "human@example.com",
        requester: "agentjam-chat",
        since,
      },
    ]);
  });

  it("subscribes the schedule to the mailbox of the provider its account belongs to", async () => {
    await EventServices.watchEmails(SCHEDULE, {
      ...context,
      credentials: vi.fn().mockResolvedValue(OUTLOOK_CREDENTIALS),
    });

    const outlookMailbox: Mailbox = {
      provider: "outlook",
      emailAddress: OWN_ADDRESS,
    };

    expect(await WatchCommands.findMailbox(outlookMailbox)).toMatchObject({
      subscriptions: [{ scheduleId: "schedule-1" }],
    });

    expect(await storedWatch()).toBeUndefined();
  });
});

describe("Auto-draft tools", () => {
  const OUTLOOK_MAILBOX: Mailbox = {
    provider: "outlook",
    emailAddress: OWN_ADDRESS,
  };

  const task = {
    from: "agentjam-chat",
    id: "task-1",
    principal: "human@example.com",
  } as IncomingTask;

  const adapter = {
    getAccountAddresses: async () => ({
      primary: OWN_ADDRESS,
      all: [OWN_ADDRESS],
    }),
  } as unknown as MailAdapter;

  const toolsFor = () => autoDraftTools(task, adapter, OUTLOOK_CREDENTIALS);

  const run = (toolName: keyof ReturnType<typeof toolsFor>, input: object) =>
    toolsFor()[toolName].execute!(input, {
      toolCallId: "call-1",
      messages: [],
      context: {},
    });

  it("adds a rule under its own holder for the account, pinned to the task's account", async () => {
    const authorize = vi.spyOn(fakeEmailConnection, "authorize");

    await run("addAutoDraftRule", {
      filter: "Bug reports",
      instructions: "Thank them",
    });

    const holder = {
      requester: "agentjam-chat",
      id: "auto-draft:human@example.com:outlook:me@example.com",
    };

    expect(authorize).toHaveBeenCalledExactlyOnceWith(
      { ...holder, principal: "human@example.com" },
      { pinTo: { requester: "agentjam-chat", id: "task-1" } },
    );

    expect(await WatchCommands.findMailbox(OUTLOOK_MAILBOX)).toMatchObject({
      rules: [{ grantId: holder.id, filter: "Bug reports" }],
    });
  });

  it("releases the account's holder once its last rule is removed", async () => {
    await run("addAutoDraftRule", {
      filter: "Bug reports",
      instructions: "Thank them",
    });

    await run("disableAutoDrafts", {});

    expect(releasedHolders).toEqual(
      new Set([
        holderKey({
          requester: "agentjam-chat",
          id: "auto-draft:human@example.com:outlook:me@example.com",
        }),
      ]),
    );
  });
});
