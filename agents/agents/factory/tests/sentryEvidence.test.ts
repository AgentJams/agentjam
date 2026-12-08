import { describe, expect, it, vi } from "vitest";
import { SentryServices } from "../src/sentry/services.js";
import type { SentryIssueReference } from "../src/sentry/types.js";

const REFERENCE: SentryIssueReference = {
  region: "us",
  organization: "acme",
  issueId: "4501",
};

const EVENTS_PATH = "/api/0/organizations/acme/issues/4501/events/";

const ISSUE_PATH = "/api/0/organizations/acme/issues/4501/";

const RELEASES_PATH = "/api/0/organizations/acme/releases/";

const SINCE = new Date("2026-11-17T00:00:00.000Z");

interface SentryAnswer {
  body: unknown;
  next?: string;
}

const link = (next: string | undefined) =>
  `<https://us.sentry.io/next>; rel="previous"; results="false"; cursor="0:0:1", ` +
  `<https://us.sentry.io/next>; rel="next"; results="${next !== undefined}"; cursor="${next ?? "0:100:0"}"`;

const stubSentry = (pages: Record<string, Record<string, SentryAnswer>>) => {
  const requests: { url: URL; authorization: string | null }[] = [];

  vi.stubGlobal(
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);

      const answer =
        pages[url.pathname]?.[url.searchParams.get("cursor") ?? ""];

      requests.push({
        url,
        authorization: new Headers(init?.headers).get("authorization"),
      });

      return answer === undefined
        ? new Response("Not Found", { status: 404 })
        : Response.json(answer.body, { headers: { link: link(answer.next) } });
    },
  );

  return requests;
};

const event = (id: string, dateCreated: string) => ({
  eventID: id,
  dateCreated,
  title: "TypeError: Cannot read properties of undefined",
  message: "",
  platform: "node",
  culprit: "applyCoupon",
  tags: [
    { key: "release", value: "checkout@4.2.1" },
    { key: "environment", value: "production" },
  ],
});

describe("SentryServices.evidenceSources", () => {
  it("pages through every event of the issue by the Link header's cursor", async () => {
    const requests = stubSentry({
      [EVENTS_PATH]: {
        "": {
          body: [event("event-3", "2026-11-18T05:23:04Z")],
          next: "0:100:0",
        },
        "0:100:0": {
          body: [event("event-2", "2026-11-18T05:22:04Z")],
          next: "0:200:0",
        },
        "0:200:0": { body: [event("event-1", "2026-11-18T05:21:04Z")] },
      },
    });

    const { errorEvents } = SentryServices.evidenceSources(
      "sentry-token",
      REFERENCE,
    );

    const { events, complete } = await errorEvents.listEvents(
      new AbortController().signal,
    );

    expect(complete).toBe(true);

    expect(events.map(({ id }) => id)).toEqual([
      "event-3",
      "event-2",
      "event-1",
    ]);

    expect(events[0]).toEqual({
      id: "event-3",
      timestamp: new Date("2026-11-18T05:23:04Z"),
      title: "TypeError: Cannot read properties of undefined",
      message: undefined,
      release: "checkout@4.2.1",
      environment: "production",
      platform: "node",
      culprit: "applyCoupon",
      tags: { release: "checkout@4.2.1", environment: "production" },
    });

    expect(
      requests.map(({ url }) => [
        url.host,
        url.pathname,
        url.searchParams.get("per_page"),
        url.searchParams.get("cursor"),
      ]),
    ).toEqual([
      ["us.sentry.io", EVENTS_PATH, "100", null],
      ["us.sentry.io", EVENTS_PATH, "100", "0:100:0"],
      ["us.sentry.io", EVENTS_PATH, "100", "0:200:0"],
    ]);

    expect(
      requests.every(
        ({ authorization }) => authorization === "Bearer sentry-token",
      ),
    ).toBe(true);
  });

  it("lists the releases of the issue's project as deploys, back to the time asked for", async () => {
    const requests = stubSentry({
      [ISSUE_PATH]: {
        "": { body: { id: "4501", project: { id: "77", slug: "shop" } } },
      },
      [RELEASES_PATH]: {
        "": {
          next: "0:100:0",
          body: [
            {
              version: "checkout@4.2.1",
              dateCreated: "2026-11-18T05:10:00Z",
              dateReleased: null,
              url: null,
              lastDeploy: {
                environment: "production",
                dateFinished: "2026-11-18T05:18:00Z",
                url: "https://ci.example.com/deploys/9",
              },
            },
            {
              version: "checkout@4.2.0",
              dateCreated: "2026-11-17T03:00:00Z",
              dateReleased: "2026-11-17T03:10:00Z",
              lastDeploy: null,
            },
          ],
        },
        "0:100:0": {
          next: "0:200:0",
          body: [
            { version: "checkout@4.1.9", dateCreated: "2026-11-10T09:00:00Z" },
          ],
        },
        "0:200:0": {
          body: [
            { version: "checkout@4.1.8", dateCreated: "2026-11-03T09:00:00Z" },
          ],
        },
      },
    });

    const { deploys } = SentryServices.evidenceSources(
      "sentry-token",
      REFERENCE,
    );

    expect(await deploys.listDeploys(SINCE)).toEqual([
      {
        version: "checkout@4.2.1",
        deployedAt: new Date("2026-11-18T05:18:00Z"),
        environment: "production",
        url: "https://ci.example.com/deploys/9",
        source: "sentry",
      },
      {
        version: "checkout@4.2.0",
        deployedAt: new Date("2026-11-17T03:10:00Z"),
        environment: undefined,
        url: undefined,
        source: "sentry",
      },
    ]);

    expect(
      requests.map(({ url }) => [
        url.pathname,
        url.searchParams.get("project"),
        url.searchParams.get("cursor"),
      ]),
    ).toEqual([
      [ISSUE_PATH, null, null],
      [RELEASES_PATH, "77", null],
      [RELEASES_PATH, "77", "0:100:0"],
    ]);
  });
});
