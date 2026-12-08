import { describe, expect, it, vi } from "vitest";
import type {
  ConnectionFetch,
  CredentialSource,
  JsonObject,
  TriggerContext,
  TriggerSchedule,
} from "../src/index.js";
import type { DatadogAlertData } from "../src/platforms/datadog.js";
import {
  datadogConnection,
  datadogTriggers,
  datadogWebhooks,
} from "../src/platforms/datadog.js";
import { expectEventsParsed } from "./helpers.js";

const secret = "agent-secret";

const url = "https://agent.example/webhooks/datadog";

const scope = "service:checkout AND env:prod";

const connection = datadogConnection();

const webhooksPath = "/api/v1/integration/webhooks/configuration/webhooks";

const variablesPath =
  "/api/v1/integration/webhooks/configuration/custom-variables";

const rulesPath = "/api/v2/monitor/notification_rule";

type Resource = JsonObject & { name: string };

/** Datadog's API for one organization, keeping the webhooks, variables and notification rules it's sent. */
const fakeDatadog = (events: JsonObject[] = []) => {
  const webhooks = new Map<string, Resource>();
  const variables = new Map<string, Resource>();
  const rules = new Map<string, Resource>();
  const requests: { method: string; path: string; search: URLSearchParams }[] =
    [];

  const answerResource = (
    store: Map<string, Resource>,
    method: string,
    name: string | undefined,
    body: Resource,
  ) => {
    const found = name === undefined ? undefined : store.get(name);
    if (method === "POST") store.set(body.name, body);
    if (method === "PUT" && found) store.set(body.name, body);
    if (method === "DELETE" && name !== undefined) store.delete(name);
    if (method !== "POST" && !found) {
      return new Response("Not Found", { status: 404 });
    }

    return Response.json(method === "DELETE" ? {} : (found ?? body));
  };

  const answerRule = (
    method: string,
    id: string | undefined,
    body: Resource,
  ) => {
    if (method === "GET") {
      return Response.json({
        data: [...rules.entries()].map(([ruleId, attributes]) => ({
          id: ruleId,
          attributes,
        })),
      });
    }

    const ruleId = id ?? `rule-${rules.size + 1}`;
    if (method === "DELETE") rules.delete(ruleId);
    else rules.set(ruleId, (body.data as { attributes: Resource }).attributes);

    return Response.json({ data: { id: ruleId } });
  };

  const fetch = vi.fn<ConnectionFetch>(async (input, init = {}) => {
    const target = new URL(input as string, "https://api.datadoghq.eu");
    const method = init.method ?? "GET";
    const body = init.body
      ? (JSON.parse(init.body as string) as Resource)
      : ({} as Resource);
    requests.push({
      method,
      path: target.pathname,
      search: target.searchParams,
    });

    const [base, name] = [
      target.pathname.replace(/\/[^/]+$/, ""),
      target.pathname.split("/").at(-1),
    ];
    if (target.pathname === "/api/v2/events") {
      return Response.json({ data: events });
    }

    if (target.pathname.startsWith(rulesPath)) {
      return answerRule(
        method,
        target.pathname === rulesPath ? undefined : name,
        body,
      );
    }

    if (target.pathname === webhooksPath || base === webhooksPath) {
      return answerResource(
        webhooks,
        method,
        base === webhooksPath ? name : undefined,
        body,
      );
    }

    return answerResource(
      variables,
      method,
      base === variablesPath ? name : undefined,
      body,
    );
  });

  return { webhooks, variables, rules, requests, fetch };
};

const scheduleOf = (id = "s1"): TriggerSchedule => ({
  id,
  from: "alice",
  principal: "guest:alice",
  text: "Investigate Datadog alerts",
  skill: "investigate",
  trigger: "monitor_alert",
  config: { scope },
});

const contextOf = (
  fetch: ConnectionFetch,
  fire: TriggerContext["fire"] = async () => {},
): TriggerContext => ({
  fire,
  credentials: (async (_connection: CredentialSource) =>
    "") as TriggerContext["credentials"],
  account: async () => undefined,
  connectionFetch: () => fetch,
  connectionConfig: async () => ({ site: "datadoghq.eu" }),
});

const activate = async (
  datadog: ReturnType<typeof fakeDatadog>,
  options: {
    fire?: TriggerContext["fire"];
    onError?: (error: unknown) => void;
  } = {},
) => {
  const triggers = datadogTriggers(connection, {
    url,
    secret,
    onError: options.onError ?? (() => {}),
  });
  const activation = await triggers.monitor_alert.onScheduleActive(
    scheduleOf(),
    contextOf(datadog.fetch, options.fire),
  );

  return activation!;
};

const payloadOf = (overrides: Record<string, string> = {}) => ({
  eventId: "7001",
  monitorId: "42",
  transition: "Triggered",
  title: "[Triggered] Checkout latency is high",
  message: "p99 latency is above 2s",
  date: "1795700000000",
  query: "avg(last_5m):avg:checkout.latency{env:prod} > 2",
  tags: "service:checkout,env:prod",
  url: "https://app.datadoghq.eu/monitors/42",
  ...overrides,
});

describe("Datadog monitor alerts", () => {
  it("gives each schedule its own webhook, secret and notification rule for the scope", async () => {
    const datadog = fakeDatadog();

    const { eventKeys = [] } = await activate(datadog);
    const name = eventKeys[0]!.split(":")[1]!;
    const webhook = datadog.webhooks.get(name)!;
    const variable = [...datadog.variables.values()][0]!;

    expect(eventKeys).toEqual([
      expect.stringMatching(/^datadog:agentjam-[0-9a-f]{16}$/),
    ]);
    expect(webhook.url).toBe(url);
    expect(JSON.parse(webhook.custom_headers as string)).toEqual({
      "x-agentjam-subscription": name,
      "x-agentjam-secret": `$${variable.name}`,
    });
    expect(JSON.parse(webhook.payload as string)).toMatchObject({
      eventId: "$ID",
      url: "https://app.datadoghq.eu/monitors/$ALERT_ID",
    });
    expect(variable).toMatchObject({
      is_secret: true,
      value: expect.any(String),
    });
    expect([...datadog.rules.values()]).toEqual([
      { name, filter: { scope }, recipients: [`webhook-${name}`] },
    ]);
  });

  it("links a monitor on a regional site under the site itself", async () => {
    const datadog = fakeDatadog();
    const context = {
      ...contextOf(datadog.fetch),
      connectionConfig: async () => ({ site: "us3.datadoghq.com" }),
    };

    await datadogTriggers(connection, {
      url,
      secret,
    }).monitor_alert.onScheduleActive(scheduleOf(), context);
    const webhook = [...datadog.webhooks.values()][0]!;

    expect(JSON.parse(webhook.payload as string)).toMatchObject({
      url: "https://us3.datadoghq.com/monitors/$ALERT_ID",
    });
  });

  it("updates the schedule's webhook in place when it activates again", async () => {
    const datadog = fakeDatadog();

    await activate(datadog);
    await activate(datadog);

    expect(datadog.webhooks.size).toBe(1);
    expect(datadog.variables.size).toBe(1);
    expect(datadog.rules.size).toBe(1);
    expect(datadog.requests.map(({ method }) => method)).toContain("PATCH");
  });

  it("removes the webhook, secret and rule once the schedule ends, but not on a handover", async () => {
    const datadog = fakeDatadog();
    const { stop } = await activate(datadog);

    await stop!({ reason: "handover" });
    const kept = datadog.webhooks.size;
    await stop!({ reason: "ended" });

    expect(kept).toBe(1);
    expect(datadog.webhooks.size).toBe(0);
    expect(datadog.variables.size).toBe(0);
    expect(datadog.rules.size).toBe(0);
  });

  it("reads a webhook carrying the schedule's secret under the key it subscribed to", async () => {
    const datadog = fakeDatadog();
    const { eventKeys = [] } = await activate(datadog);
    const name = eventKeys[0]!.split(":")[1]!;
    const value = [...datadog.variables.values()][0]!.value as string;

    const { response, events } = await datadogWebhooks({ secret }).receive({
      headers: { "x-agentjam-subscription": name, "x-agentjam-secret": value },
      body: JSON.stringify(payloadOf()),
    });

    expect(response.status).toBe(200);
    expect(events).toEqual([
      {
        type: "event",
        eventKeys,
        event: {
          id: "datadog:42:7001",
          summary:
            "Datadog monitor firing: [Triggered] Checkout latency is high",
          data: {
            monitorId: "42",
            title: "[Triggered] Checkout latency is high",
            status: "firing",
            severity: "critical",
            message: "p99 latency is above 2s",
            tags: ["service:checkout", "env:prod"],
            query: "avg(last_5m):avg:checkout.latency{env:prod} > 2",
            url: "https://app.datadoghq.eu/monitors/42",
            changedAt: new Date(1795700000000).toISOString(),
          } satisfies DatadogAlertData,
        },
      },
    ]);
    await expectEventsParsed(
      datadogTriggers(connection, { url, secret }).monitor_alert,
      events,
    );
  });

  it.each([
    {
      case: "another schedule's secret",
      headers: { "x-agentjam-secret": "wrong" },
    },
    { case: "no secret", headers: {} },
  ])("rejects a webhook carrying $case", async ({ headers }) => {
    const { response, events } = await datadogWebhooks({ secret }).receive({
      headers: {
        "x-agentjam-subscription": "agentjam-0000000000000000",
        ...headers,
      },
      body: JSON.stringify(payloadOf()),
    });

    expect(response).toEqual({ status: 401, body: "Invalid webhook secret" });
    expect(events).toEqual([]);
  });

  it("reads renotifications and test notifications as no event", async () => {
    const datadog = fakeDatadog();
    const { eventKeys = [] } = await activate(datadog);
    const name = eventKeys[0]!.split(":")[1]!;
    const value = [...datadog.variables.values()][0]!.value as string;
    const headers = {
      "x-agentjam-subscription": name,
      "x-agentjam-secret": value,
    };

    const renotified = await datadogWebhooks({ secret }).receive({
      headers,
      body: JSON.stringify(payloadOf({ transition: "Re-Triggered" })),
    });
    const tested = await datadogWebhooks({ secret }).receive({
      headers,
      body: JSON.stringify(payloadOf({ eventId: "" })),
    });

    expect(renotified.events).toEqual([]);
    expect(tested.events).toEqual([]);
  });

  it("polls the event stream for transitions a lost webhook would miss, with the ids webhooks carry", async () => {
    const fire = vi.fn<TriggerContext["fire"]>(async () => {});
    const datadog = fakeDatadog([
      {
        attributes: {
          timestamp: "2026-11-26T20:00:00.000Z",
          message: "Recovered",
          tags: ["service:checkout"],
          attributes: {
            title: "[Recovered] Checkout latency is high",
            evt: { id: "7002" },
            monitor: {
              id: 42,
              query: "avg:checkout.latency",
              transition: { transition_type: "alert recovery" },
            },
          },
        },
      },
      { attributes: { timestamp: "2026-11-26T20:00:00.000Z", attributes: {} } },
    ]);

    const { stop } = await activate(datadog, { fire });
    await vi.waitFor(() => expect(fire).toHaveBeenCalled());
    await stop!({ reason: "closing" });
    const poll = datadog.requests.find(
      ({ path }) => path === "/api/v2/events",
    )!;

    expect(poll.search.get("filter[query]")).toContain(`(${scope})`);
    expect(fire.mock.calls).toEqual([
      [
        expect.objectContaining({
          id: "datadog:42:7002",
          data: expect.objectContaining({
            status: "resolved",
            severity: "info",
            url: "https://app.datadoghq.eu/monitors/42",
          }),
        }),
      ],
    ]);
    await expectEventsParsed(
      datadogTriggers(connection, { url, secret }).monitor_alert,
      fire.mock.calls.map(([event]) => event),
    );
  });

  it("reports a failed poll to onError", async () => {
    const onError = vi.fn<(error: unknown) => void>();
    const datadog = fakeDatadog();
    datadog.fetch.mockImplementation(async (input) =>
      (input as string).startsWith("/api/v2/events")
        ? new Response("rate limited", { status: 429 })
        : Response.json({}),
    );

    const { stop } = await activate(datadog, { onError });
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());
    await stop!({ reason: "closing" });

    expect(String(onError.mock.calls[0]![0])).toContain(
      "Datadog answered 429 for /api/v2/events",
    );
  });
});
