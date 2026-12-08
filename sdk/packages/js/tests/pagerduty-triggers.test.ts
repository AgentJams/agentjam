import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CredentialSource,
  JsonObject,
  TriggerContext,
  TriggerSchedule,
} from "../src/index.js";
import type { PagerDutyIncidentData } from "../src/platforms/pagerduty.js";
import {
  pagerdutyIncidentEvents,
  pagerdutyTriggers,
  pagerdutyWebhooks,
} from "../src/platforms/pagerduty.js";
import { expectEventsParsed } from "./helpers.js";

const secret = "agent-secret";

const url = "https://agent.example/webhooks/pagerduty";

const pagerdutyAccount: CredentialSource = {
  provider: "pagerduty",
  scopes: ["webhook_subscriptions.read", "webhook_subscriptions.write"],
  authorize: async () => undefined,
  token: async () => "pd_token",
  account: async () => undefined,
  release: async () => {},
  watch: () => () => {},
};

type Subscription = JsonObject & {
  id: string;
  description: string;
  events: string[];
  filter: JsonObject;
  delivery_method: {
    url: string;
    custom_headers: { name: string; value: string }[];
  };
};

/** PagerDuty's API for one account, listing its webhook subscriptions a page at a time. */
const fakePagerDuty = (others = 0) => {
  const subscriptions: Subscription[] = Array.from(
    { length: others },
    (_, index) => ({
      id: `OTHER${index}`,
      description: `other-${index}`,
      events: [],
      filter: {},
      delivery_method: { url: "", custom_headers: [] },
    }),
  );
  const requests: { method: string; url: URL; authorization: string | null }[] =
    [];

  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init = {}) => {
    const target = new URL(input as string);
    const method = init.method ?? "GET";
    requests.push({
      method,
      url: target,
      authorization: new Headers(init.headers).get("authorization"),
    });

    if (method === "GET") {
      const offset = Number(target.searchParams.get("offset"));
      const limit = Number(target.searchParams.get("limit"));

      return Response.json({
        webhook_subscriptions: subscriptions.slice(offset, offset + limit),
        more: offset + limit < subscriptions.length,
      });
    }

    if (method === "DELETE") {
      const id = target.pathname.split("/").at(-1);
      subscriptions.splice(
        subscriptions.findIndex((found) => found.id === id),
        1,
      );

      return new Response(null, { status: 204 });
    }

    const { webhook_subscription: created } = JSON.parse(
      init.body as string,
    ) as {
      webhook_subscription: Subscription;
    };
    subscriptions.push({ ...created, id: `SUB${subscriptions.length}` });

    return Response.json({ webhook_subscription: created }, { status: 201 });
  });

  return { subscriptions, requests, fetch };
};

const scheduleOf = (config: Record<string, unknown> = {}): TriggerSchedule => ({
  id: "s1",
  from: "alice",
  principal: "guest:alice",
  text: "Respond to incidents",
  skill: "respond",
  trigger: "incident",
  config,
});

const contextOf = (): TriggerContext => ({
  fire: async () => {},
  credentials: (async (connection: CredentialSource) =>
    connection.token({
      requester: "alice",
      id: "s1",
    })) as TriggerContext["credentials"],
  account: async () => undefined,
  connectionFetch: () => fetch,
  connectionConfig: async () => ({}),
});

const activate = async (config: Record<string, unknown> = {}) => {
  const triggers = pagerdutyTriggers(pagerdutyAccount, { url, secret });
  const activation = await triggers.incident.onScheduleActive(
    scheduleOf(config),
    contextOf(),
  );

  return activation!;
};

const findOwn = (subscriptions: Subscription[]) =>
  subscriptions.find(({ description }) => description.startsWith("agentjam-"))!;

const readHeaders = ({ delivery_method }: Subscription) =>
  Object.fromEntries(
    delivery_method.custom_headers.map(({ name, value }) => [name, value]),
  );

const incidentPayload = (overrides: JsonObject = {}) => ({
  event: {
    id: "01DEN9ZX0MP8UZ2N2ST7Z9PAPJ",
    event_type: "incident.acknowledged",
    resource_type: "incident",
    occurred_at: "2026-11-26T20:00:00.000Z",
    agent: { id: "PUSER01", summary: "Alice", type: "user_reference" },
    data: {
      id: "PINC001",
      type: "incident",
      title: "Checkout is down",
      status: "acknowledged",
      html_url: "https://acme.pagerduty.com/incidents/PINC001",
    },
    ...overrides,
  },
});

describe("PagerDuty incidents", () => {
  let pagerduty: ReturnType<typeof fakePagerDuty>;

  beforeEach(() => {
    pagerduty = fakePagerDuty();
    vi.stubGlobal("fetch", pagerduty.fetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("subscribes each schedule to every incident event of the account, carrying its own name and secret", async () => {
    const { eventKeys = [] } = await activate();
    const own = findOwn(pagerduty.subscriptions);

    expect(eventKeys).toEqual([`pagerduty:${own.description}`]);
    expect(own).toMatchObject({
      type: "webhook_subscription",
      events: [...pagerdutyIncidentEvents],
      filter: { type: "account_reference" },
      delivery_method: { type: "http_delivery_method", url },
    });
    expect(readHeaders(own)).toEqual({
      "x-agentjam-subscription": own.description,
      "x-agentjam-secret": expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(pagerduty.requests[0]!.authorization).toBe("Bearer pd_token");
  });

  it.each([
    {
      config: { service: "PSVC001" },
      filter: { type: "service_reference", id: "PSVC001" },
    },
    {
      config: { team: "PTEAM01" },
      filter: { type: "team_reference", id: "PTEAM01" },
    },
  ])("narrows the subscription to $filter.type", async ({ config, filter }) => {
    await activate({ ...config, events: ["incident.triggered"] });

    expect(findOwn(pagerduty.subscriptions)).toMatchObject({
      events: ["incident.triggered"],
      filter,
    });
  });

  it("replaces the schedule's subscription when it activates again, finding it past the first page", async () => {
    pagerduty = fakePagerDuty(150);
    vi.stubGlobal("fetch", pagerduty.fetch);

    await activate();
    await activate();

    expect(pagerduty.subscriptions).toHaveLength(151);
  });

  it("removes the subscription once the schedule ends", async () => {
    const { stop } = await activate();

    await stop!({ reason: "ended" });

    expect(pagerduty.subscriptions).toEqual([]);
  });

  it("explains a request PagerDuty refuses", async () => {
    pagerduty.fetch.mockResolvedValue(
      new Response("Forbidden", { status: 403 }),
    );

    await expect(activate()).rejects.toThrow(
      "PagerDuty answered 403 for /webhook_subscriptions?limit=100&offset=0: Forbidden",
    );
  });

  it("reads an incident webhook carrying the schedule's secret under the key it subscribed to", async () => {
    const { eventKeys = [] } = await activate();
    const headers = readHeaders(findOwn(pagerduty.subscriptions));
    const payload = incidentPayload();

    const { response, events } = await pagerdutyWebhooks({ secret }).receive({
      headers,
      body: JSON.stringify(payload),
    });

    expect(response.status).toBe(200);
    expect(events).toEqual([
      {
        type: "event",
        eventKeys,
        event: {
          id: "pagerduty:01DEN9ZX0MP8UZ2N2ST7Z9PAPJ",
          summary: "PagerDuty incident acknowledged by Alice: Checkout is down",
          data: {
            eventType: "incident.acknowledged",
            occurredAt: "2026-11-26T20:00:00.000Z",
            agent: "Alice",
            incident: payload.event.data,
          } satisfies PagerDutyIncidentData,
        },
      },
    ]);
    await expectEventsParsed(
      pagerdutyTriggers(pagerdutyAccount, { url, secret }).incident,
      events,
    );
  });

  it("names a multi-word change without an agent, and reads a ping as no event", async () => {
    await activate();
    const headers = readHeaders(findOwn(pagerduty.subscriptions));
    const webhooks = pagerdutyWebhooks({ secret });

    const added = await webhooks.receive({
      headers,
      body: JSON.stringify(
        incidentPayload({
          event_type: "incident.responder.added",
          agent: null,
        }),
      ),
    });
    const pinged = await webhooks.receive({
      headers,
      body: JSON.stringify(incidentPayload({ event_type: "pagey.ping" })),
    });

    expect(added.events[0]).toMatchObject({
      event: {
        summary: "PagerDuty incident responder added: Checkout is down",
      },
    });
    expect(pinged.events).toEqual([]);
    await expectEventsParsed(
      pagerdutyTriggers(pagerdutyAccount, { url, secret }).incident,
      added.events,
    );
  });

  it("rejects a webhook carrying another secret", async () => {
    const { response } = await pagerdutyWebhooks({ secret }).receive({
      headers: {
        "x-agentjam-subscription": "agentjam-0",
        "x-agentjam-secret": "wrong",
      },
      body: JSON.stringify(incidentPayload()),
    });

    expect(response.status).toBe(401);
  });
});
