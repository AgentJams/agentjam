import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CredentialSource,
  TriggerActivation,
  TriggerContext,
  TriggerEvent,
  TriggerSchedule,
} from "../src/index.js";
import { AgentJamError, MemoryWatermarkStore } from "../src/index.js";
import { microsoftTriggers } from "../src/platforms/microsoft.js";
import { expectEventsParsed } from "./helpers.js";

const start = new Date("2026-03-02T09:00:00.000Z");

const minuteMs = 60_000;

const graph = "https://graph.microsoft.com/v1.0";

const pageSize = 2;

type Triggers = ReturnType<typeof microsoftTriggers>;

type Item = { id: string } & Record<string, unknown>;

const minutesIn = (minutes: number) =>
  new Date(start.getTime() + minutes * minuteMs).toISOString();

const messageOf = (id: string, receivedMinutes: number) => ({
  id,
  subject: `Invoice ${id}`,
  from: { emailAddress: { name: "Bob", address: "bob@contoso.com" } },
  bodyPreview: "Please find attached",
  receivedDateTime: minutesIn(receivedMinutes),
  conversationId: `conversation-${id}`,
  hasAttachments: true,
  webLink: `https://outlook.office365.com/owa/?ItemID=${id}`,
});

const eventOf = (id: string, createdMinutes: number) => ({
  id,
  subject: `Sync ${id}`,
  organizer: { emailAddress: { name: "Bob", address: "bob@contoso.com" } },
  start: { dateTime: "2026-03-03T10:00:00.0000000", timeZone: "UTC" },
  end: { dateTime: "2026-03-03T10:30:00.0000000", timeZone: "UTC" },
  location: { displayName: "" },
  isOnlineMeeting: true,
  createdDateTime: minutesIn(createdMinutes),
  webLink: `https://outlook.office365.com/calendar/item/${id}`,
});

const fileOf = (id: string, modifiedMinutes: number) => ({
  id,
  name: `${id}.docx`,
  size: 2048,
  file: { mimeType: "application/msword" },
  lastModifiedDateTime: minutesIn(modifiedMinutes),
  lastModifiedBy: { user: { displayName: "Bob" } },
  webUrl: `https://contoso-my.sharepoint.com/${id}.docx`,
});

/**
 * Microsoft Graph for one human, paging `pageSize` items at a time. Delta links hold how many changes they've seen,
 * so a sync resumed from one sees only the changes after it.
 */
const fakeGraph = () => {
  const messages: Item[] = [];
  const files: Item[] = [];
  const events: Item[] = [];
  const requests: Request[] = [];

  const answerPage = (
    items: Item[],
    offset: number,
    linkTo: (offset: number) => string,
    deltaLink?: string,
  ) => {
    const next = offset + pageSize;

    return Response.json({
      value: items.slice(offset, next),
      ...(next < items.length
        ? { "@odata.nextLink": linkTo(next) }
        : deltaLink && { "@odata.deltaLink": deltaLink }),
    });
  };

  const answerDelta = (items: Item[], base: string, from: number) =>
    answerPage(
      items,
      from,
      (offset) => `${base}?$skiptoken=${offset}`,
      `${base}?$deltatoken=${items.length}`,
    );

  const answerMail = (url: URL) => {
    const base = `${url.origin}${url.pathname}`;
    const token =
      url.searchParams.get("$skiptoken") ?? url.searchParams.get("$deltatoken");
    if (token !== null) return answerDelta(messages, base, Number(token));

    const receivedAfter = url.searchParams
      .get("$filter")!
      .replace("receivedDateTime ge ", "");
    const first = messages.findIndex(
      ({ receivedDateTime }) =>
        Date.parse(receivedDateTime as string) >= Date.parse(receivedAfter),
    );

    return answerDelta(messages, base, first === -1 ? messages.length : first);
  };

  const answerDrive = (url: URL) => {
    const base = `${url.origin}${url.pathname}`;
    const token = url.searchParams.get("token");

    return token === "latest"
      ? Response.json({
          value: [],
          "@odata.deltaLink": `${base}?token=${files.length}`,
        })
      : answerPage(
          files,
          Number(token),
          (offset) => `${base}?token=${offset}`,
          `${base}?token=${files.length}`,
        );
  };

  const answerEvents = (url: URL) => {
    const createdAfter = url.searchParams
      .get("$filter")!
      .replace("createdDateTime gt ", "");
    const created = events
      .filter(
        ({ createdDateTime }) =>
          Date.parse(createdDateTime as string) > Date.parse(createdAfter),
      )
      .toSorted((first, second) =>
        String(first.createdDateTime).localeCompare(
          String(second.createdDateTime),
        ),
      );

    return answerPage(
      created,
      Number(url.searchParams.get("$skiptoken") ?? 0),
      (offset) => {
        const next = new URL(url);
        next.searchParams.set("$skiptoken", String(offset));

        return next.toString();
      },
    );
  };

  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    requests.push(request);

    if (url.pathname.endsWith("/messages/delta")) return answerMail(url);
    if (url.pathname === "/v1.0/me/drive/root/delta") return answerDrive(url);
    if (url.pathname === "/v1.0/me/events") return answerEvents(url);

    return new Response("Not Found", { status: 404 });
  });

  const requestedUrls = () => requests.map(({ url }) => new URL(url));

  return { messages, files, events, requests, fetch, requestedUrls };
};

const scheduleOf = (
  trigger: string,
  config: Record<string, unknown> = {},
): TriggerSchedule => ({
  id: "s1",
  from: "alice",
  principal: "guest:alice",
  text: "Triage each new email",
  skill: "triage",
  trigger,
  config,
});

const microsoftAccount: CredentialSource = {
  provider: "microsoft",
  scopes: ["mail.read", "calendars.read", "files.read"],
  authorize: async () => undefined,
  token: async () => "graph-token",
  release: async () => {},
  watch: () => () => {},
};

const contextOf = (fired: TriggerEvent[]): TriggerContext => ({
  fire: async (event) => {
    fired.push(event);
  },
  credentials: (async (connection: CredentialSource) =>
    connection.token({
      requester: "alice",
      id: "s1",
    })) as TriggerContext["credentials"],
  account: async () => ({ id: "oid-1", name: "alice@contoso.com" }),
  connectionFetch: () => fetch,
  connectionConfig: async () => ({}),
});

const activations: TriggerActivation[] = [];

const activate = async (
  triggers: Triggers,
  trigger: keyof Triggers,
  context: TriggerContext,
  config?: Record<string, unknown>,
): Promise<TriggerActivation> => {
  const activation =
    (await triggers[trigger].onScheduleActive(
      scheduleOf(trigger, config),
      context,
    )) ?? {};

  activations.push(activation);
  await vi.advanceTimersByTimeAsync(0);

  return activation;
};

let microsoft: ReturnType<typeof fakeGraph>;

beforeEach(() => {
  vi.useFakeTimers({ now: start });
  microsoft = fakeGraph();
  vi.stubGlobal("fetch", microsoft.fetch);
});

afterEach(async () => {
  await Promise.all(
    activations
      .splice(0)
      .map(async ({ stop }) => stop?.({ reason: "closing" })),
  );
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("email_received", () => {
  it("fires each email that arrives in the inbox after the schedule starts, through every page", async () => {
    const fired: TriggerEvent[] = [];
    microsoft.messages.push(messageOf("m0", -5));
    await activate(
      microsoftTriggers(microsoftAccount),
      "email_received",
      contextOf(fired),
    );

    microsoft.messages.push(
      messageOf("m1", 0.2),
      { id: "m0", "@removed": { reason: "deleted" } },
      messageOf("m2", 0.5),
    );
    await vi.advanceTimersByTimeAsync(minuteMs);

    const [first] = microsoft.requestedUrls();
    expect(first?.pathname).toBe("/v1.0/me/mailFolders/inbox/messages/delta");
    expect(first?.searchParams.get("changeType")).toBe("created");
    expect(first?.searchParams.get("$filter")).toBe(
      `receivedDateTime ge ${minutesIn(0)}`,
    );
    expect(microsoft.requests[0]?.headers.get("prefer")).toBe(
      'IdType="ImmutableId", outlook.timezone="UTC"',
    );
    expect(microsoft.requests[0]?.headers.get("authorization")).toBe(
      "Bearer graph-token",
    );
    expect(fired).toEqual([
      {
        id: "microsoft:oid-1:email:m1",
        summary: "New email from Bob: Invoice m1",
        data: {
          messageId: "m1",
          folder: "inbox",
          subject: "Invoice m1",
          from: "bob@contoso.com",
          fromName: "Bob",
          preview: "Please find attached",
          receivedAt: minutesIn(0.2),
          conversationId: "conversation-m1",
          hasAttachments: true,
          url: "https://outlook.office365.com/owa/?ItemID=m1",
        },
      },
      expect.objectContaining({ id: "microsoft:oid-1:email:m2" }),
    ]);
    await expectEventsParsed(
      microsoftTriggers(microsoftAccount).email_received,
      fired,
    );
  });

  it("watches the mail folder the schedule names", async () => {
    await activate(
      microsoftTriggers(microsoftAccount),
      "email_received",
      contextOf([]),
      { folder: "archive" },
    );

    expect(microsoft.requestedUrls()[0]?.pathname).toBe(
      "/v1.0/me/mailFolders/archive/messages/delta",
    );
  });

  it("resumes from the delta link of the session that last watched the schedule", async () => {
    const watermarks = new MemoryWatermarkStore();
    const fired: TriggerEvent[] = [];
    const first = await activate(
      microsoftTriggers(microsoftAccount, { watermarks }),
      "email_received",
      contextOf([]),
    );
    microsoft.messages.push(messageOf("m1", 0.5));
    await vi.advanceTimersByTimeAsync(minuteMs);
    await first.stop?.({ reason: "handover" });

    microsoft.messages.push(messageOf("m2", 3));
    vi.setSystemTime(minutesIn(10));
    await activate(
      microsoftTriggers(microsoftAccount, { watermarks }),
      "email_received",
      contextOf(fired),
    );

    expect(
      microsoft.requestedUrls().at(-1)?.searchParams.get("$deltatoken"),
    ).toBe("1");
    expect(fired.map(({ id }) => id)).toEqual(["microsoft:oid-1:email:m2"]);
    await expect(watermarks.get("alice/s1")).resolves.toEqual({
      link: `${graph}/me/mailFolders/inbox/messages/delta?$deltatoken=2`,
    });
  });

  it("starts the sync over from now once Microsoft Graph expires it, and reports the gap", async () => {
    const onError = vi.fn<(error: unknown) => void>();
    const fired: TriggerEvent[] = [];
    await activate(
      microsoftTriggers(microsoftAccount, { onError }),
      "email_received",
      contextOf(fired),
    );
    microsoft.fetch.mockResolvedValueOnce(
      new Response("Sync state not found", { status: 410 }),
    );

    await vi.advanceTimersByTimeAsync(minuteMs);
    microsoft.messages.push(messageOf("m1", 1.5));
    await vi.advanceTimersByTimeAsync(minuteMs);

    expect(onError.mock.lastCall?.[0]).toHaveProperty(
      "message",
      "Couldn't check the inbox mail folder for new email: Microsoft Graph expired the sync, so it starts over from now",
    );
    expect(microsoft.requestedUrls().at(-1)?.searchParams.get("$filter")).toBe(
      `receivedDateTime ge ${minutesIn(1)}`,
    );
    expect(fired.map(({ id }) => id)).toEqual(["microsoft:oid-1:email:m1"]);
  });

  it("reports a failed poll and keeps the delta link until one succeeds", async () => {
    const onError = vi.fn<(error: unknown) => void>();
    const watermarks = new MemoryWatermarkStore();
    microsoft.fetch.mockResolvedValueOnce(
      new Response("InvalidAuthenticationToken", { status: 401 }),
    );

    await activate(
      microsoftTriggers(microsoftAccount, { onError, watermarks }),
      "email_received",
      contextOf([]),
    );

    const [failure] = onError.mock.lastCall ?? [];
    expect(failure).toBeInstanceOf(AgentJamError);
    expect(failure).toHaveProperty(
      "message",
      "Couldn't check the inbox mail folder for new email: Microsoft Graph answered 401 for /v1.0/me/mailFolders/inbox/messages/delta: InvalidAuthenticationToken",
    );
    await expect(watermarks.get("alice/s1")).resolves.toEqual({
      link: expect.stringContaining("changeType=created"),
    });
  });

  it("refuses a schedule without a connected Microsoft account", async () => {
    const context = { ...contextOf([]), account: async () => undefined };

    await expect(
      microsoftTriggers(microsoftAccount).email_received.onScheduleActive(
        scheduleOf("email_received"),
        context,
      ),
    ).rejects.toThrow("The schedule has no Microsoft account connected");
  });
});

describe("calendar_event_created", () => {
  it("fires the events created since the schedule started, oldest first, through every page", async () => {
    const fired: TriggerEvent[] = [];
    microsoft.events.push(eventOf("e0", -10));
    await activate(
      microsoftTriggers(microsoftAccount),
      "calendar_event_created",
      contextOf(fired),
    );

    microsoft.events.push(
      eventOf("e3", 0.7),
      eventOf("e1", 0.2),
      eventOf("e2", 0.5),
    );
    await vi.advanceTimersByTimeAsync(minuteMs);

    const last = microsoft.requestedUrls().at(-1);
    expect(last?.searchParams.get("$orderby")).toBe("createdDateTime");
    expect(microsoft.requests.at(-1)?.headers.get("prefer")).toContain(
      'outlook.timezone="UTC"',
    );
    expect(fired).toEqual([
      {
        id: "microsoft:oid-1:event:e1",
        summary: "New calendar event: Sync e1",
        data: {
          eventId: "e1",
          subject: "Sync e1",
          organizer: "bob@contoso.com",
          start: { dateTime: "2026-03-03T10:00:00.0000000", timeZone: "UTC" },
          end: { dateTime: "2026-03-03T10:30:00.0000000", timeZone: "UTC" },
          location: null,
          isOnlineMeeting: true,
          createdAt: minutesIn(0.2),
          url: "https://outlook.office365.com/calendar/item/e1",
        },
      },
      expect.objectContaining({ id: "microsoft:oid-1:event:e2" }),
      expect.objectContaining({ id: "microsoft:oid-1:event:e3" }),
    ]);
    await expectEventsParsed(
      microsoftTriggers(microsoftAccount).calendar_event_created,
      fired,
    );
  });

  it("looks back two minutes before the last check, never before the schedule started", async () => {
    await activate(
      microsoftTriggers(microsoftAccount),
      "calendar_event_created",
      contextOf([]),
    );

    await vi.advanceTimersByTimeAsync(5 * minuteMs);

    expect(
      microsoft
        .requestedUrls()
        .map((url) =>
          url.searchParams.get("$filter")?.replace("createdDateTime gt ", ""),
        ),
    ).toEqual([
      minutesIn(0),
      minutesIn(0),
      minutesIn(0),
      minutesIn(0),
      minutesIn(1),
      minutesIn(2),
    ]);
  });
});

describe("file_changed", () => {
  it("fires each file added or changed after the schedule starts, leaving out folders and deletions", async () => {
    const fired: TriggerEvent[] = [];
    microsoft.files.push(fileOf("old", -10));
    await activate(
      microsoftTriggers(microsoftAccount),
      "file_changed",
      contextOf(fired),
    );

    microsoft.files.push(
      {
        id: "folder",
        name: "Reports",
        folder: {},
        lastModifiedDateTime: minutesIn(0.1),
      },
      fileOf("report", 0.2),
      { id: "gone", deleted: {}, lastModifiedDateTime: minutesIn(0.3) },
      fileOf("report", 0.6),
    );
    await vi.advanceTimersByTimeAsync(minuteMs);

    expect(microsoft.requestedUrls()[0]?.searchParams.get("token")).toBe(
      "latest",
    );
    expect(fired).toEqual([
      {
        id: `microsoft:oid-1:file:report:${minutesIn(0.2)}`,
        summary: "File changed in OneDrive: report.docx",
        data: {
          itemId: "report",
          name: "report.docx",
          size: 2048,
          mimeType: "application/msword",
          modifiedAt: minutesIn(0.2),
          modifiedBy: "Bob",
          url: "https://contoso-my.sharepoint.com/report.docx",
        },
      },
      expect.objectContaining({
        id: `microsoft:oid-1:file:report:${minutesIn(0.6)}`,
      }),
    ]);
    await expectEventsParsed(
      microsoftTriggers(microsoftAccount).file_changed,
      fired,
    );
  });
});
