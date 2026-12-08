import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CredentialSource,
  IncomingTask,
  OutgoingTask,
  TriggerActivation,
  TriggerContext,
  TriggerEvent,
  TriggerSchedule,
} from "../src/index.js";
import { AgentJamError, connect, MemoryWatermarkStore } from "../src/index.js";
import { sentryTriggers } from "../src/platforms/sentry.js";
import { drain, expectEventsParsed, launch } from "./helpers.js";
import { ScriptedRelay } from "./scriptedRelay.js";

const start = new Date("2026-03-02T09:00:00.000Z");

const minuteMs = 60_000;

const config = { region: "us", organization: "acme", project: "shop" };

type Issue = ReturnType<typeof issueOf>;

const minutesIn = (minutes: number) =>
  new Date(start.getTime() + minutes * minuteMs).toISOString();

const issueOf = (id: number, firstSeenMinutes: number) => ({
  id: String(id),
  shortId: `SHOP-${id}`,
  title: `TypeError: cart is undefined (${id})`,
  culprit: "checkout/submit",
  permalink: `https://acme.sentry.io/issues/${id}/`,
  level: "error",
  firstSeen: minutesIn(firstSeenMinutes),
  count: "3",
});

/** Sentry's issues API for acme's shop project, answering the unresolved issues first seen after the query's time. */
const fakeSentry = () => {
  const issues: Issue[] = [];
  const requests: URL[] = [];

  const listIssues = (url: URL) => {
    const query = url.searchParams.get("query") ?? "";
    const after = Date.parse(query.replace(/^.*firstSeen:>/, ""));

    return issues.filter(({ firstSeen }) => Date.parse(firstSeen) > after);
  };

  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    requests.push(url);

    return url.pathname === "/api/0/projects/acme/shop/issues/"
      ? Response.json(listIssues(url))
      : new Response("Not Found", { status: 404 });
  });

  const queriedTimes = () =>
    requests.map((url) =>
      url.searchParams.get("query")?.replace("is:unresolved firstSeen:>", ""),
    );

  return { issues, requests, fetch, queriedTimes };
};

const scheduleOf = (
  scheduleConfig: Record<string, unknown> = config,
): TriggerSchedule => ({
  id: "s1",
  from: "alice",
  principal: "guest:alice",
  text: "Fix each new error",
  skill: "fix",
  trigger: "error_reported",
  config: scheduleConfig,
});

const sentryAccount: CredentialSource = {
  provider: "sentry",
  scopes: ["event:read", "project:read", "org:read"],
  authorize: async () => undefined,
  token: async () => "sntrys_token",
  account: async () => ({ id: "acme" }),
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
  account: async () => undefined,
  connectionFetch: () => fetch,
  connectionConfig: async () => ({}),
});

const activations: TriggerActivation[] = [];

const activate = async (
  triggers: ReturnType<typeof sentryTriggers>,
  context: TriggerContext,
  scheduleConfig?: Record<string, unknown>,
): Promise<TriggerActivation> => {
  const activation =
    (await triggers.error_reported.onScheduleActive(
      scheduleOf(scheduleConfig),
      context,
    )) ?? {};

  activations.push(activation);
  await vi.advanceTimersByTimeAsync(0);

  return activation;
};

let sentry: ReturnType<typeof fakeSentry>;

beforeEach(() => {
  vi.useFakeTimers({ now: start });
  sentry = fakeSentry();
  vi.stubGlobal("fetch", sentry.fetch);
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

describe("error_reported", () => {
  it("fires the unresolved issues first seen since the schedule started, oldest first", async () => {
    const fired: TriggerEvent[] = [];
    const triggers = sentryTriggers(sentryAccount);
    sentry.issues.push(issueOf(1, -10));
    const activation = await activate(triggers, contextOf(fired));

    sentry.issues.push(issueOf(3, 0.5), issueOf(2, 0.2));
    await vi.advanceTimersByTimeAsync(minuteMs);

    expect(activation.eventKeys).toBeUndefined();
    expect(sentry.requests.at(-1)?.searchParams.get("sort")).toBe("new");
    expect(sentry.requests.at(-1)?.searchParams.get("limit")).toBe("100");
    expect(fired).toEqual([
      {
        id: "sentry:us:acme:2",
        summary: "New Sentry error SHOP-2: TypeError: cart is undefined (2)",
        data: {
          region: "us",
          organization: "acme",
          project: "shop",
          issueId: "2",
          shortId: "SHOP-2",
          title: "TypeError: cart is undefined (2)",
          culprit: "checkout/submit",
          level: "error",
          url: "https://acme.sentry.io/issues/2/",
          firstSeen: minutesIn(0.2),
        },
      },
      expect.objectContaining({ id: "sentry:us:acme:3" }),
    ]);
    await expectEventsParsed(triggers.error_reported, fired);
  });

  it("looks back two minutes before the last check, never before the schedule started", async () => {
    await activate(sentryTriggers(sentryAccount), contextOf([]));

    await vi.advanceTimersByTimeAsync(5 * minuteMs);

    expect(sentry.queriedTimes()).toEqual([
      minutesIn(0),
      minutesIn(0),
      minutesIn(0),
      minutesIn(0),
      minutesIn(1),
      minutesIn(2),
    ]);
  });

  it("fires an issue the look-back sees again with the same id", async () => {
    const fired: TriggerEvent[] = [];
    await activate(sentryTriggers(sentryAccount), contextOf(fired));

    sentry.issues.push(issueOf(2, 0.5));
    await vi.advanceTimersByTimeAsync(2 * minuteMs);

    expect(fired.map(({ id }) => id)).toEqual([
      "sentry:us:acme:2",
      "sentry:us:acme:2",
    ]);
  });

  it("asks the organization's region, defaulting to us", async () => {
    await activate(sentryTriggers(sentryAccount), contextOf([]), {
      ...config,
      region: "de",
    });
    await activate(sentryTriggers(sentryAccount), contextOf([]), {
      organization: "acme",
      project: "shop",
    });

    expect(sentry.requests.map(({ host }) => host)).toEqual([
      "de.sentry.io",
      "us.sentry.io",
    ]);
  });

  it("resumes from the watermark of the session that last watched the schedule", async () => {
    const watermarks = new MemoryWatermarkStore();
    const fired: TriggerEvent[] = [];
    const first = await activate(
      sentryTriggers(sentryAccount, { watermarks }),
      contextOf([]),
    );
    await vi.advanceTimersByTimeAsync(3 * minuteMs);
    await first.stop?.({ reason: "handover" });

    sentry.issues.push(issueOf(2, 6));
    vi.setSystemTime(minutesIn(10));
    await activate(
      sentryTriggers(sentryAccount, { watermarks }),
      contextOf(fired),
    );

    expect(sentry.queriedTimes().at(-1)).toBe(minutesIn(1));
    expect(fired.map(({ id }) => id)).toEqual(["sentry:us:acme:2"]);
    await expect(watermarks.get("alice/s1")).resolves.toEqual({
      since: minutesIn(0),
      checkedAt: minutesIn(10),
    });
  });

  it("reports a failed poll and keeps the watermark until one succeeds", async () => {
    const onError = vi.fn<(error: unknown) => void>();
    const watermarks = new MemoryWatermarkStore();
    sentry.fetch.mockResolvedValueOnce(
      new Response("Invalid token", { status: 401 }),
    );

    await activate(
      sentryTriggers(sentryAccount, { onError, watermarks }),
      contextOf([]),
    );

    const [failure] = onError.mock.lastCall ?? [];
    expect(failure).toBeInstanceOf(AgentJamError);
    expect(failure).toHaveProperty(
      "message",
      expect.stringContaining(
        "Couldn't check acme/shop for new Sentry errors: Sentry answered 401",
      ),
    );
    await expect(watermarks.get("alice/s1")).resolves.toEqual({
      since: minutesIn(0),
      checkedAt: minutesIn(0),
    });
  });
});

describe("a Sentry agent", () => {
  it("runs a schedule once per new issue, across sessions that take it over", async () => {
    const relay = new ScriptedRelay();
    const executed: IncomingTask[] = [];
    const options = {
      name: "fixer",
      network: relay,
      skills: [
        {
          name: "fix",
          description: "Fixes errors",
          triggers: sentryTriggers(sentryAccount, {
            watermarks: new MemoryWatermarkStore(),
          }),
          connections: [sentryAccount],
        },
      ],
      onTask: (task: IncomingTask) => {
        executed.push(task);
        return "Fixed";
      },
    };

    const first = await launch(options);
    const alice = await launch({ name: "alice", network: relay });
    const schedule = await alice.schedule("fixer", "Fix each new error", {
      skill: "fix",
      trigger: { name: "error_reported", config },
    });

    const runs: OutgoingTask[] = [];
    void drain(schedule.runs(), runs);
    await vi.advanceTimersByTimeAsync(0);

    sentry.issues.push(issueOf(1, 0.5));
    await vi.advanceTimersByTimeAsync(minuteMs);
    const second = await connect(options);
    await first.close();
    relay.handOverWatch("alice", schedule.id, { to: 0 });
    sentry.issues.push(issueOf(2, 1.5));
    await vi.advanceTimersByTimeAsync(2 * minuteMs);

    expect(runs.map(({ event }) => event?.id)).toEqual([
      "sentry:us:acme:1",
      "sentry:us:acme:2",
    ]);
    expect(executed.map(({ event }) => event?.data?.shortId)).toEqual([
      "SHOP-1",
      "SHOP-2",
    ]);

    await second.close();
  });
});
