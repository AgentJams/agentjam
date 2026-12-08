import { once } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type * as BulkConstants from "../src/bulk/constants.js";
import { BulkServices } from "../src/bulk/services.js";
import type * as FollowUpConstants from "../src/followUp/constants.js";
import { FollowUpServices } from "../src/followUp/services.js";
import type * as MailConstants from "../src/mail/constants.js";
import type { MailProvider, MailSearch } from "../src/mail/types.js";
import { SubscriptionServices } from "../src/subscriptions/services.js";
import { unsubscribeOptions } from "../src/subscriptions/utils.js";
import { gmailMailbox, outlookMailbox } from "./bulkFakes.js";
import { OWN_ADDRESS } from "./fakes.js";

vi.mock("../src/bulk/constants.js", async (importOriginal) => ({
  ...(await importOriginal<typeof BulkConstants>()),
  BULK_CHUNK_SIZE: 2,
  BULK_LIST_SIZE: 3,
}));

vi.mock("../src/mail/constants.js", async (importOriginal) => ({
  ...(await importOriginal<typeof MailConstants>()),
  OUTLOOK_SEARCH_PAGE_SIZE: 2,
}));

vi.mock("../src/followUp/constants.js", async (importOriginal) => ({
  ...(await importOriginal<typeof FollowUpConstants>()),
  MAX_FOLLOW_UP_THREADS: 5,
}));

const DAY_MS = 24 * 60 * 60 * 1000;

const NEWSLETTER_QUERY = "from:news@example.com";

const SENT_SEARCHES: Record<MailProvider, MailSearch> = {
  gmail: { query: "in:sent" },
  outlook: { query: "received>=2026-01-01", folder: "sentitems" },
};

const ONE_CLICK = {
  "List-Unsubscribe":
    "<https://news.example.com/u/abc>, <mailto:leave@news.example.com?subject=unsubscribe%20abc>",
  "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
};

const newsletter = (issue: number) => ({
  from: "Checkout News <news@example.com>",
  subject: `This week in checkout #${issue}`,
  text: `Issue ${issue} of the weekly newsletter.`,
  headers: ONE_CLICK,
});

const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS - 60_000);

const sentTo = (to: string, subject: string) => ({
  from: OWN_ADDRESS,
  to,
  subject,
  text: `About ${subject}.`,
});

describe.each([gmailMailbox, outlookMailbox])(
  "reports over a fake $provider mailbox",
  (mailbox) => {
    const context = () => ({
      adapter: mailbox.adapter(),
      signal: new AbortController().signal,
    });

    beforeAll(() => mailbox.start());

    afterAll(() => mailbox.stop());

    beforeEach(() => mailbox.reset("Newsletters"));

    describe("listing", () => {
      it("lists every match past one page, newest first, and changes nothing", async () => {
        const ids: string[] = [];

        for (const issue of [1, 2, 3, 4, 5]) {
          ids.push(
            await mailbox.deliver(newsletter(issue), {
              receivedAt: new Date(Date.UTC(2026, 0, issue)),
              read: issue === 5,
            }),
          );
        }

        await mailbox.deliver({
          from: "alice@example.com",
          subject: "Lunch on Friday",
          text: "Are you free?",
        });

        const before = mailbox.raw();

        const listing = await BulkServices.list(context(), {
          query: NEWSLETTER_QUERY,
        });

        expect(listing).toMatchObject({
          matched: 5,
          threads: 5,
          capped: false,
        });

        expect(mailbox.searchPages()).toBeGreaterThanOrEqual(3);

        expect(
          listing.emails.map(({ subject, unread }) => ({ subject, unread })),
        ).toEqual([
          { subject: "This week in checkout #5", unread: false },
          { subject: "This week in checkout #4", unread: true },
          { subject: "This week in checkout #3", unread: true },
        ]);

        expect(listing.emails[0]).toMatchObject({
          threadId: mailbox.threadOf(ids[4]!),
          date: "2026-01-05T00:00:00.000Z",
        });

        expect(listing.emails[0]?.snippet).toContain("Issue 5");
        expect(mailbox.raw()).toEqual(before);
        expect(mailbox.writes()).toEqual([]);
      });

      it("reports no match as an empty listing", async () => {
        const listing = await BulkServices.list(context(), {
          query: NEWSLETTER_QUERY,
        });

        expect(listing).toEqual({
          matched: 0,
          threads: 0,
          capped: false,
          emails: [],
        });
      });
    });

    describe("reading", () => {
      it("reads the emails the mailbox still has in full, in the order asked for", async () => {
        const first = await mailbox.deliver(newsletter(1));
        const second = await mailbox.deliver(newsletter(2));

        const messages = await mailbox
          .adapter()
          .readMessages([second, "gone", first]);

        expect(messages.map(({ id, subject }) => ({ id, subject }))).toEqual([
          { id: second, subject: "This week in checkout #2" },
          { id: first, subject: "This week in checkout #1" },
        ]);

        expect(messages[0]?.body).toContain(
          "Issue 2 of the weekly newsletter.",
        );

        expect(mailbox.writes()).toEqual([]);
      });

      it("describes a thread's emails oldest first, and no emails for a thread it lacks", async () => {
        const asked = await mailbox.deliver(
          { from: "dave@example.com", subject: "Which plan", text: "Check?" },
          { receivedAt: daysAgo(4) },
        );

        await mailbox.deliver(sentTo("dave@example.com", "Re: Which plan"), {
          sent: true,
          threadId: mailbox.threadOf(asked),
          receivedAt: daysAgo(2),
        });

        const adapter = mailbox.adapter();
        const thread = await adapter.describeThread(mailbox.threadOf(asked));

        expect(thread.map(({ subject }) => subject)).toEqual([
          "Which plan",
          "Re: Which plan",
        ]);

        expect(await adapter.describeThread("no-such-thread")).toEqual([]);
      });
    });

    describe("unanswered threads", () => {
      const search = SENT_SEARCHES[mailbox.provider];

      it("finds the threads whose latest email the owner sent to someone else, longest waiting first", async () => {
        const quote = await mailbox.deliver(
          sentTo("bob@example.com", "Quote for the Q3 order"),
          { sent: true, receivedAt: daysAgo(5) },
        );

        const lunch = await mailbox.deliver(
          sentTo("carol@example.com", "Lunch next week"),
          { sent: true, receivedAt: daysAgo(10) },
        );

        await mailbox.deliver(
          {
            from: "carol@example.com",
            subject: "Re: Lunch next week",
            text: "Tuesday works.",
          },
          { threadId: mailbox.threadOf(lunch), receivedAt: daysAgo(9) },
        );

        const question = await mailbox.deliver(
          {
            from: "dave@example.com",
            subject: "Which plan are we on",
            text: "Can you check?",
          },
          { receivedAt: daysAgo(4) },
        );

        await mailbox.deliver(
          sentTo("dave@example.com", "Re: Which plan are we on"),
          {
            sent: true,
            threadId: mailbox.threadOf(question),
            receivedAt: daysAgo(2),
          },
        );

        await mailbox.deliver(sentTo(OWN_ADDRESS, "Note to self"), {
          sent: true,
          receivedAt: daysAgo(3),
        });

        const contract = await mailbox.deliver(
          sentTo("erin@example.com", "Contract draft"),
          { sent: true, receivedAt: daysAgo(7) },
        );

        await mailbox.deliver(
          sentTo("erin@example.com", "Re: Contract draft"),
          {
            draft: true,
            threadId: mailbox.threadOf(contract),
            receivedAt: daysAgo(1),
          },
        );

        const before = mailbox.raw();
        const report = await FollowUpServices.unanswered(context(), search);

        expect(report).toMatchObject({
          matched: 5,
          threads: 5,
          capped: false,
          unansweredCount: 3,
        });

        expect(
          report.unanswered.map(
            ({ threadId, subject, waitingDays, emails }) => ({
              threadId,
              subject,
              waitingDays,
              emails,
            }),
          ),
        ).toEqual([
          {
            threadId: mailbox.threadOf(contract),
            subject: "Contract draft",
            waitingDays: 7,
            emails: 1,
          },
          {
            threadId: mailbox.threadOf(quote),
            subject: "Quote for the Q3 order",
            waitingDays: 5,
            emails: 1,
          },
          {
            threadId: mailbox.threadOf(question),
            subject: "Re: Which plan are we on",
            waitingDays: 2,
            emails: 2,
          },
        ]);

        expect(report.unanswered[0]?.to).toContain("erin@example.com");
        expect(mailbox.raw()).toEqual(before);
        expect(mailbox.writes()).toEqual([]);
      });

      it("checks no more threads than its limit, and says it was capped", async () => {
        for (const day of [1, 2, 3, 4, 5, 6]) {
          await mailbox.deliver(
            sentTo(`person${day}@example.com`, `Question ${day}`),
            { sent: true, receivedAt: daysAgo(day) },
          );
        }

        const report = await FollowUpServices.unanswered(context(), search);

        expect(report).toMatchObject({
          matched: 6,
          threads: 5,
          capped: true,
          unansweredCount: 5,
        });
      });
    });

    describe("mailing lists", () => {
      let linkServer: Server;
      let linkRequests: number;
      let linkUrl: string;

      beforeAll(async () => {
        linkServer = createServer((_request, response) => {
          linkRequests += 1;
          response.end("unsubscribed");
        });

        linkServer.listen(0, "127.0.0.1");
        await once(linkServer, "listening");

        const { port } = linkServer.address() as AddressInfo;

        linkUrl = `http://127.0.0.1:${port}/unsubscribe`;
      });

      afterAll(() => {
        linkServer.close();
      });

      beforeEach(() => {
        linkRequests = 0;
      });

      it("groups the lists' email by sender with how to leave each, and opens no link", async () => {
        for (const issue of [1, 2, 3]) {
          await mailbox.deliver(newsletter(issue), {
            receivedAt: new Date(Date.UTC(2026, 0, issue)),
            read: issue === 1,
          });
        }

        await mailbox.deliver({
          from: "Deals <deals@shop.example>",
          subject: "Weekly deals",
          text: "This weekly round of deals.",
          headers: { "List-Unsubscribe": "<mailto:unsub@shop.example>" },
        });

        await mailbox.deliver({
          from: "Tracker <t@tracker.example>",
          subject: "Your weekly report",
          text: "Your weekly numbers.",
          headers: { "List-Unsubscribe": `<${linkUrl}>` },
        });

        await mailbox.deliver({
          from: "alice@example.com",
          subject: "Weekly sync",
          text: "Can we move the weekly sync?",
        });

        const before = mailbox.raw();

        const report = await SubscriptionServices.list(context(), {
          query: "weekly",
        });

        expect(report).toMatchObject({
          matched: 6,
          capped: false,
          fromLists: 5,
          senderCount: 3,
        });

        expect(report.senders[0]).toMatchObject({
          sender: "news@example.com",
          count: 3,
          unread: 2,
          newest: "2026-01-03T00:00:00.000Z",
          oldest: "2026-01-01T00:00:00.000Z",
          unsubscribe: {
            links: ["https://news.example.com/u/abc"],
            emails: [
              { address: "leave@news.example.com", subject: "unsubscribe abc" },
            ],
            oneClick: true,
          },
        });

        expect(
          Object.fromEntries(
            report.senders
              .slice(1)
              .map(({ sender, unsubscribe }) => [sender, unsubscribe]),
          ),
        ).toEqual({
          "deals@shop.example": {
            links: [],
            emails: [{ address: "unsub@shop.example", subject: "unsubscribe" }],
            oneClick: false,
          },
          "t@tracker.example": { links: [], emails: [], oneClick: false },
        });

        expect(linkRequests).toBe(0);
        expect(mailbox.raw()).toEqual(before);
        expect(mailbox.writes()).toEqual([]);
      });
    });
  },
);

describe("unsubscribe options", () => {
  it("keeps secure links and email addresses, and nothing else a header names", () => {
    expect(
      unsubscribeOptions(
        "<javascript:alert(1)>, <http://plain.example/u>, <https://a.example/u>, " +
          "<https://b.example/u>, <https://c.example/u>, <mailto:not-an-address>, " +
          "<mailto:leave@a.example?subject=Remove%20me&body=ignore>",
        "",
      ),
    ).toEqual({
      links: ["https://a.example/u", "https://b.example/u"],
      emails: [{ address: "leave@a.example", subject: "Remove me" }],
      oneClick: false,
    });
  });

  it("calls a list one-click only when it has a link and says so in its post header", () => {
    const post = "List-Unsubscribe=One-Click";

    expect(unsubscribeOptions("<https://a.example/u>", post).oneClick).toBe(
      true,
    );

    expect(unsubscribeOptions("<mailto:leave@a.example>", post).oneClick).toBe(
      false,
    );

    expect(unsubscribeOptions("<https://a.example/u>", "").oneClick).toBe(
      false,
    );

    expect(unsubscribeOptions("", "")).toEqual({
      links: [],
      emails: [],
      oneClick: false,
    });
  });

  it("has no code that requests anything in the entities that read links out of email", async () => {
    const entities = ["subscriptions", "followUp", "extract"];

    const sources = await Promise.all(
      entities.map(async (entity) => {
        const directory = new URL(`../src/${entity}/`, import.meta.url);
        const files = await readdir(directory);

        return Promise.all(
          files.map((file) => readFile(new URL(file, directory), "utf8")),
        );
      }),
    );

    for (const source of sources.flat()) {
      expect(source).not.toMatch(
        /\bfetch\(|node:https?|undici|axios|googleapis|XMLHttpRequest/,
      );
    }
  });
});
