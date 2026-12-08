import { useMemoryMongo } from "@agentjam/lib-testing";
import { AgentDeclinedError } from "@agentjam/sdk";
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
import { BulkPlanModel } from "../src/bulk/models.js";
import { BulkServices } from "../src/bulk/services.js";
import type { BulkContext } from "../src/bulk/types.js";
import { database } from "../src/database/models.js";
import type * as MailConstants from "../src/mail/constants.js";
import type { MailChange } from "../src/mail/types.js";
import { gmailMailbox, outlookMailbox } from "./bulkFakes.js";
import { OWN_ADDRESS } from "./fakes.js";

vi.mock("../src/bulk/constants.js", async (importOriginal) => ({
  ...(await importOriginal<typeof BulkConstants>()),
  BULK_CHUNK_SIZE: 2,
  BULK_SAMPLE_SIZE: 2,
  MAX_BULK_MESSAGES: 6,
}));

vi.mock("../src/mail/constants.js", async (importOriginal) => ({
  ...(await importOriginal<typeof MailConstants>()),
  OUTLOOK_SEARCH_PAGE_SIZE: 2,
}));

const OWNER_LABEL = "Newsletters";

const NEWSLETTER_QUERY = "from:news@example.com";

const DAY_MS = 24 * 60 * 60 * 1000;

const EVERY_CHANGE: MailChange[] = [
  { action: "trash" },
  { action: "archive" },
  { action: "markRead", read: true },
  { action: "addLabels", labels: [OWNER_LABEL, "Receipts"] },
  { action: "removeLabels", labels: [OWNER_LABEL] },
];

const newsletter = (issue: number) => ({
  from: "Checkout News <news@example.com>",
  subject: `This week in checkout #${issue}`,
  text: `Issue ${issue} of the newsletter.`,
});

const receivedAt = (issue: number) => new Date(Date.UTC(2026, 0, issue));

useMemoryMongo(database);

describe.each([gmailMailbox, outlookMailbox])(
  "bulk plans on a fake $provider mailbox",
  (mailbox) => {
    let newsletterIds: string[];
    let otherId: string;

    const contextOf = (overrides: Partial<BulkContext> = {}): BulkContext => ({
      adapter: mailbox.adapter(),
      owner: {
        principal: "alice",
        provider: mailbox.provider,
        emailAddress: OWN_ADDRESS,
      },
      allowedActions: EVERY_CHANGE.map(({ action }) => action),
      signal: new AbortController().signal,
      ...overrides,
    });

    const previewed = async (change: MailChange, query = NEWSLETTER_QUERY) => {
      const { planId } = await BulkServices.preview(
        contextOf(),
        { query },
        change,
      );

      return planId!;
    };

    const placesOf = (ids: string[]) =>
      ids.map((id) => mailbox.states()[id]!.place);

    beforeAll(async () => {
      await mailbox.start();
    });

    afterAll(async () => {
      await mailbox.stop();
    });

    beforeEach(async () => {
      await BulkPlanModel.deleteMany({});
      mailbox.reset(OWNER_LABEL);

      newsletterIds = [
        await mailbox.deliver(newsletter(1), { receivedAt: receivedAt(1) }),
        await mailbox.deliver(newsletter(2), {
          read: true,
          receivedAt: receivedAt(2),
        }),
        await mailbox.deliver(newsletter(3), {
          archived: true,
          labels: [OWNER_LABEL],
          receivedAt: receivedAt(3),
        }),
        await mailbox.deliver(newsletter(4), {
          labels: [OWNER_LABEL],
          receivedAt: receivedAt(4),
        }),
        await mailbox.deliver(newsletter(5), {
          read: true,
          receivedAt: receivedAt(5),
        }),
      ];

      otherId = await mailbox.deliver(
        {
          from: "Alice <alice@example.com>",
          subject: "Lunch on Friday",
          text: "Are you free?",
        },
        { receivedAt: receivedAt(6) },
      );
    });

    it("dry-runs a plan over every page of matches, and changes nothing", async () => {
      const before = mailbox.raw();

      const preview = await BulkServices.preview(
        contextOf(),
        { query: NEWSLETTER_QUERY },
        { action: "trash" },
      );

      expect(preview).toMatchObject({
        matched: 5,
        threads: 5,
        capped: false,
        newest: [
          { subject: "This week in checkout #5" },
          { subject: "This week in checkout #4" },
        ],
        oldest: [
          { subject: "This week in checkout #2" },
          { subject: "This week in checkout #1" },
        ],
      });

      expect(preview.planId).toEqual(expect.any(String));
      expect(mailbox.searchPages()).toBe(3);
      expect(mailbox.raw()).toEqual(before);
      expect(mailbox.writes()).toEqual([]);
    });

    it("dry-runs a label change without creating the label", async () => {
      const preview = await BulkServices.preview(
        contextOf(),
        { query: NEWSLETTER_QUERY },
        { action: "addLabels", labels: [OWNER_LABEL, "Receipts"] },
      );

      expect(preview.createsLabels).toEqual(["Receipts"]);
      expect(mailbox.labels()).toEqual([OWNER_LABEL]);
      expect(mailbox.writes()).toEqual([]);
    });

    it("stores no plan when nothing matches", async () => {
      const preview = await BulkServices.preview(
        contextOf(),
        { query: "from:nobody@example.com" },
        { action: "trash" },
      );

      expect(preview).toMatchObject({ planId: undefined, matched: 0 });
      expect(await BulkPlanModel.countDocuments()).toBe(0);
    });

    it("applies a plan to exactly the messages its dry run matched", async () => {
      const planId = await previewed({ action: "trash" });

      const lateId = await mailbox.deliver(newsletter(6), {
        receivedAt: receivedAt(7),
      });

      const outcome = await BulkServices.apply(contextOf(), planId);

      expect(outcome).toEqual({
        planId,
        changed: 5,
        unchanged: 0,
        drafts: 0,
        missing: 0,
      });

      expect(placesOf(newsletterIds)).toEqual(Array(5).fill("trash"));
      expect(placesOf([lateId, otherId])).toEqual(["inbox", "inbox"]);
    });

    it("leaves drafts alone, and counts the messages already changed", async () => {
      const draftId = await mailbox.deliver(
        {
          from: OWN_ADDRESS,
          to: "news@example.com",
          subject: "Re: This week in checkout #5",
          text: "Please unsubscribe me.",
        },
        { draft: true, receivedAt: receivedAt(7) },
      );

      const before = mailbox.raw()[draftId];

      const planId = await previewed(
        { action: "addLabels", labels: [OWNER_LABEL] },
        "subject:checkout",
      );

      const outcome = await BulkServices.apply(contextOf(), planId);

      expect(outcome).toMatchObject({ changed: 3, unchanged: 2, drafts: 1 });
      expect(mailbox.raw()[draftId]).toEqual(before);

      expect(newsletterIds.map((id) => mailbox.states()[id]!.labels)).toEqual(
        Array.from({ length: 5 }, () => [OWNER_LABEL]),
      );
    });

    it.each(EVERY_CHANGE)(
      "undoes an applied $action plan, restoring every message it changed",
      async (change) => {
        const before = mailbox.raw();
        const planId = await previewed(change);

        await BulkServices.apply(contextOf(), planId);

        expect(mailbox.raw()).not.toEqual(before);

        const { restored } = await BulkServices.undo(contextOf(), planId);

        expect(restored).toBeGreaterThan(0);
        expect(mailbox.raw()).toEqual(before);
      },
    );

    it("undoes the part of a change that was made before it failed", async () => {
      const before = mailbox.raw();
      const planId = await previewed({ action: "trash" });
      const adapter = mailbox.adapter();
      const changeMessages = adapter.changeMessages.bind(adapter);

      vi.spyOn(adapter, "changeMessages")
        .mockImplementationOnce(changeMessages)
        .mockRejectedValue(new Error("The provider is down"));

      await expect(
        BulkServices.apply(contextOf({ adapter }), planId),
      ).rejects.toThrow("The provider is down");

      expect(placesOf(newsletterIds)).toEqual([
        "inbox",
        "inbox",
        "archive",
        "trash",
        "trash",
      ]);

      await expect(BulkServices.apply(contextOf(), planId)).rejects.toThrow(
        AgentDeclinedError,
      );

      await BulkServices.undo(contextOf(), planId);

      expect(mailbox.raw()).toEqual(before);
    });

    it("limits a plan to its owner and to the changes the skill makes", async () => {
      const before = mailbox.raw();
      const planId = await previewed({ action: "trash" });

      const strangers = contextOf({
        owner: { ...contextOf().owner, principal: "bob" },
      });

      const labelsOnly = contextOf({ allowedActions: ["addLabels"] });

      await expect(
        BulkServices.preview(
          labelsOnly,
          { query: NEWSLETTER_QUERY },
          { action: "trash" },
        ),
      ).rejects.toThrow(AgentDeclinedError);

      await expect(BulkServices.apply(strangers, planId)).rejects.toThrow(
        AgentDeclinedError,
      );

      await expect(BulkServices.apply(labelsOnly, planId)).rejects.toThrow(
        AgentDeclinedError,
      );

      expect(mailbox.raw()).toEqual(before);

      await BulkServices.apply(contextOf(), planId);

      await expect(BulkServices.undo(strangers, planId)).rejects.toThrow(
        AgentDeclinedError,
      );

      await expect(BulkServices.undo(labelsOnly, planId)).rejects.toThrow(
        AgentDeclinedError,
      );

      expect(placesOf(newsletterIds)).toEqual(Array(5).fill("trash"));
    });

    it("applies a plan once, and only while its dry run is fresh", async () => {
      const planId = await previewed({ action: "markRead", read: true });

      await BulkServices.apply(contextOf(), planId);

      await expect(BulkServices.apply(contextOf(), planId)).rejects.toThrow(
        /only applied once/,
      );

      const before = mailbox.raw();
      const staleId = await previewed({ action: "trash" });

      await BulkPlanModel.updateOne(
        { planId: staleId },
        { $set: { previewedAt: new Date(Date.now() - 2 * DAY_MS) } },
      );

      await expect(BulkServices.apply(contextOf(), staleId)).rejects.toThrow(
        /out of date/,
      );

      expect(mailbox.raw()).toEqual(before);
    });

    it("undoes a plan once, and never a plan that wasn't applied", async () => {
      const planId = await previewed({ action: "trash" });

      await expect(BulkServices.undo(contextOf(), planId)).rejects.toThrow(
        /never applied/,
      );

      await BulkServices.apply(contextOf(), planId);
      await BulkServices.undo(contextOf(), planId);

      await expect(BulkServices.undo(contextOf(), planId)).rejects.toThrow(
        /already undone/,
      );
    });

    it("refuses to remove a label the mailbox doesn't have", async () => {
      await expect(
        BulkServices.preview(
          contextOf(),
          { query: NEWSLETTER_QUERY },
          { action: "removeLabels", labels: ["Receipts"] },
        ),
      ).rejects.toThrow(/no label named "Receipts"/);
    });

    it("caps a plan at the most messages it covers, and says so", async () => {
      for (const issue of [6, 7, 8]) {
        newsletterIds.push(
          await mailbox.deliver(newsletter(issue), {
            receivedAt: receivedAt(issue + 1),
          }),
        );
      }

      const preview = await BulkServices.preview(
        contextOf(),
        { query: NEWSLETTER_QUERY },
        { action: "trash" },
      );

      await BulkServices.apply(contextOf(), preview.planId!);

      expect(preview).toMatchObject({ matched: 6, capped: true });

      expect(placesOf(newsletterIds)).toEqual([
        "inbox",
        "inbox",
        ...Array(6).fill("trash"),
      ]);
    });

    it("counts every match, by sender and by month", async () => {
      await mailbox.deliver(
        {
          from: "billing@shop.example",
          subject: "Your checkout receipt",
          text: "Thanks for your order.",
        },
        { receivedAt: new Date(Date.UTC(2026, 1, 3)) },
      );

      const search = { query: "subject:checkout" };
      const before = mailbox.raw();
      const bySender = await BulkServices.tally(contextOf(), search, "sender");
      const byMonth = await BulkServices.tally(contextOf(), search, "month");
      const counted = await BulkServices.tally(contextOf(), search);

      expect(bySender).toMatchObject({
        matched: 6,
        capped: false,
        groupCount: 2,
        groups: [
          {
            key: "news@example.com",
            count: 5,
            unread: 3,
            newest: receivedAt(5).toISOString(),
            oldest: receivedAt(1).toISOString(),
          },
          { key: "billing@shop.example", count: 1, unread: 1 },
        ],
      });

      expect(byMonth.groups).toMatchObject([
        { key: "2026-01", count: 5 },
        { key: "2026-02", count: 1 },
      ]);

      expect(counted).toMatchObject({ matched: 6, groups: [] });
      expect(mailbox.raw()).toEqual(before);
      expect(mailbox.writes()).toEqual([]);
    });

    it("lists the owner's recent plans, newest first", async () => {
      const trashId = await previewed({ action: "trash" });
      const readId = await previewed({ action: "markRead", read: true });

      await BulkServices.apply(contextOf(), readId);

      const plans = await BulkServices.recent(contextOf());

      const others = await BulkServices.recent(
        contextOf({ owner: { ...contextOf().owner, principal: "bob" } }),
      );

      expect(plans).toMatchObject([
        {
          planId: readId,
          query: NEWSLETTER_QUERY,
          change: { action: "markRead", read: true },
          status: "applied",
          matched: 5,
          counts: { changed: 3, unchanged: 2, drafts: 0, missing: 0 },
        },
        { planId: trashId, change: { action: "trash" }, status: "previewed" },
      ]);

      expect(others).toEqual([]);
    });
  },
);
