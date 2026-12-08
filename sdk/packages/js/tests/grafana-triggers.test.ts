import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type {
  ConnectionFetch,
  CredentialSource,
  JsonObject,
  TriggerContext,
  TriggerSchedule,
} from "../src/index.js";
import { AgentJamError } from "../src/index.js";
import type { GrafanaAlertData } from "../src/platforms/grafana.js";
import {
  grafanaConnection,
  grafanaTriggers,
  grafanaWebhooks,
} from "../src/platforms/grafana.js";
import { expectEventsParsed } from "./helpers.js";

const secret = "agent-secret";

const url = "https://agent.example/webhooks/grafana";

const connection = grafanaConnection();

const contactPointsPath = "/api/v1/provisioning/contact-points";

const policiesPath = "/api/v1/provisioning/policies";

const teamRoute = {
  receiver: "team-oncall",
  object_matchers: [["team", "=", "web"]],
};

type ContactPoint = JsonObject & {
  uid: string;
  name: string;
  settings: { hmacConfig: { secret: string } };
};

const firing = {
  labels: {
    alertname: "HighLatency",
    service: "checkout",
    __alert_rule_uid__: "rule-1",
  },
  annotations: { summary: "p99 latency is above 2s" },
  startsAt: "2026-11-26T20:00:00.000Z",
  endsAt: "0001-01-01T00:00:00Z",
  fingerprint: "f1",
  generatorURL: "https://acme.grafana.net/alerting/grafana/rule-1/view",
};

/** Grafana's API for one instance, keeping its contact points and notification policy tree. */
const fakeGrafana = (alerts: JsonObject[] = []) => {
  const contactPoints = new Map<string, ContactPoint>();
  let policies: JsonObject = { receiver: "default", routes: [teamRoute] };
  const requests: { method: string; path: string; search: URLSearchParams }[] =
    [];

  const fetch = vi.fn<ConnectionFetch>(async (input, init = {}) => {
    const target = new URL(input as string, "https://acme.grafana.net");
    const method = init.method ?? "GET";
    const body = init.body
      ? (JSON.parse(init.body as string) as JsonObject)
      : {};
    requests.push({
      method,
      path: target.pathname,
      search: target.searchParams,
    });

    if (target.pathname === policiesPath) {
      if (method === "PUT") policies = body;

      return Response.json(policies);
    }

    if (target.pathname.startsWith("/api/alertmanager/")) {
      return Response.json(alerts);
    }

    const uid = target.pathname.slice(contactPointsPath.length + 1);
    if (method === "GET") {
      const name = target.searchParams.get("name");

      return Response.json(
        [...contactPoints.values()].filter((point) => point.name === name),
      );
    }

    if (method === "DELETE") contactPoints.delete(uid);
    else contactPoints.set((body as ContactPoint).uid, body as ContactPoint);

    return Response.json(body);
  });

  return { contactPoints, readPolicies: () => policies, requests, fetch };
};

const scheduleOf = (config: Record<string, unknown> = {}): TriggerSchedule => ({
  id: "s1",
  from: "alice",
  principal: "guest:alice",
  text: "Investigate Grafana alerts",
  skill: "investigate",
  trigger: "alert",
  config,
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
  connectionConfig: async () => ({ baseUrl: "https://acme.grafana.net" }),
});

const activate = async (
  grafana: ReturnType<typeof fakeGrafana>,
  config: Record<string, unknown> = {},
  fire?: TriggerContext["fire"],
) => {
  const triggers = grafanaTriggers(connection, {
    url,
    secret,
    onError: () => {},
  });
  const activation = await triggers.alert.onScheduleActive(
    scheduleOf(config),
    contextOf(grafana.fetch, fire),
  );

  return activation!;
};

const signedRequestOf = (
  webhookSecret: string,
  payload: JsonObject,
  timestamp = String(Math.floor(Date.now() / 1000)),
) => {
  const body = JSON.stringify(payload);
  const signature = createHmac("sha256", webhookSecret)
    .update(`${timestamp}:${body}`)
    .digest("hex");

  return {
    headers: {
      "x-grafana-alerting-signature": signature,
      "x-grafana-alerting-timestamp": timestamp,
    },
    body,
  };
};

describe("Grafana alerts", () => {
  it("gives each schedule its own signed contact point, routed a copy of the alerts it matches first", async () => {
    const grafana = fakeGrafana();

    const { eventKeys = [] } = await activate(grafana, {
      matchers: 'service="checkout", env=~"prod|staging"',
    });
    const name = eventKeys[0]!.split(":")[1]!;

    expect(eventKeys).toEqual([
      expect.stringMatching(/^grafana:agentjam-[0-9a-f]{16}$/),
    ]);
    expect(grafana.contactPoints.get(name)).toMatchObject({
      name,
      type: "webhook",
      settings: { url, hmacConfig: { secret: expect.any(String) } },
    });
    expect(grafana.readPolicies().routes).toEqual([
      {
        receiver: name,
        object_matchers: [
          ["service", "=", "checkout"],
          ["env", "=~", "prod|staging"],
        ],
        continue: true,
      },
      teamRoute,
    ]);
  });

  it("updates the schedule's contact point and route in place when it activates again", async () => {
    const grafana = fakeGrafana();

    await activate(grafana);
    await activate(grafana);

    expect(grafana.contactPoints.size).toBe(1);
    expect(grafana.readPolicies().routes).toHaveLength(2);
    expect(grafana.requests.map(({ method }) => method)).toContain("PUT");
  });

  it("refuses matchers it can't read", async () => {
    await expect(
      activate(fakeGrafana(), { matchers: "not a matcher" }),
    ).rejects.toThrow(AgentJamError);
  });

  it("removes the route and contact point once the schedule ends", async () => {
    const grafana = fakeGrafana();
    const { stop } = await activate(grafana);

    await stop!({ reason: "ended" });

    expect(grafana.contactPoints.size).toBe(0);
    expect(grafana.readPolicies().routes).toEqual([teamRoute]);
  });

  it("reads each alert of a signed webhook under the key its schedule subscribed to", async () => {
    const grafana = fakeGrafana();
    const { eventKeys = [] } = await activate(grafana);
    const name = eventKeys[0]!.split(":")[1]!;
    const webhookSecret =
      grafana.contactPoints.get(name)!.settings.hmacConfig.secret;
    const resolved = {
      ...firing,
      fingerprint: "f2",
      generatorURL: "",
      endsAt: "2026-11-26T21:00:00.000Z",
    };

    const { response, events } = await grafanaWebhooks({ secret }).receive(
      signedRequestOf(webhookSecret, {
        receiver: name,
        alerts: [
          { ...firing, status: "firing" },
          { ...resolved, status: "resolved" },
        ],
      }),
    );

    expect(response.status).toBe(200);
    expect(events).toEqual([
      {
        type: "event",
        eventKeys,
        event: {
          id: `grafana:f1:${Date.parse(firing.startsAt)}:firing`,
          summary: "Grafana alert firing: HighLatency",
          data: {
            status: "firing",
            title: "HighLatency",
            labels: { alertname: "HighLatency", service: "checkout" },
            annotations: firing.annotations,
            fingerprint: "f1",
            startsAt: firing.startsAt,
            endsAt: firing.endsAt,
            url: firing.generatorURL,
          } satisfies GrafanaAlertData,
        },
      },
      {
        type: "event",
        eventKeys,
        event: expect.objectContaining({
          id: `grafana:f2:${Date.parse(firing.startsAt)}:resolved`,
          data: expect.not.objectContaining({ url: expect.anything() }),
        }),
      },
    ]);
    await expectEventsParsed(
      grafanaTriggers(connection, { url, secret }).alert,
      events,
    );
  });

  it.each([
    {
      case: "another schedule's secret",
      request: signedRequestOf("wrong", { receiver: "agentjam-0", alerts: [] }),
    },
    {
      case: "a stale timestamp",
      request: signedRequestOf(
        "wrong",
        { receiver: "agentjam-0", alerts: [] },
        "1000",
      ),
    },
    {
      case: "a body that isn't JSON",
      request: {
        headers: { "x-grafana-alerting-timestamp": String(Date.now() / 1000) },
        body: "<html>",
      },
    },
    {
      case: "no time",
      request: {
        headers: { "x-grafana-alerting-timestamp": "soon" },
        body: "{}",
      },
    },
  ])("rejects a webhook with $case", async ({ request }) => {
    const { response, events } = await grafanaWebhooks({ secret }).receive(
      request,
    );

    expect(response).toEqual({
      status: 401,
      body: "Invalid Grafana signature",
    });
    expect(events).toEqual([]);
  });

  it("polls the firing alerts it matches for any a lost webhook would miss, oldest first", async () => {
    const fire = vi.fn<TriggerContext["fire"]>(async () => {});
    const later = new Date(Date.now() + 60_000).toISOString();
    const grafana = fakeGrafana([
      { ...firing, fingerprint: "late", startsAt: later },
      { ...firing, fingerprint: "old", startsAt: "2020-01-01T00:00:00.000Z" },
      { ...firing, startsAt: new Date(Date.now() + 1000).toISOString() },
    ]);

    const { stop } = await activate(
      grafana,
      { matchers: 'service="checkout"' },
      fire,
    );
    await vi.waitFor(() => expect(fire).toHaveBeenCalledTimes(2));
    await stop!({ reason: "closing" });
    const poll = grafana.requests.find(({ path }) =>
      path.startsWith("/api/alertmanager/"),
    )!;

    expect(poll.search.getAll("filter")).toEqual(['service="checkout"']);
    expect(fire.mock.calls.map(([event]) => event.data?.fingerprint)).toEqual([
      "f1",
      "late",
    ]);
    await expectEventsParsed(
      grafanaTriggers(connection, { url, secret }).alert,
      fire.mock.calls.map(([event]) => event),
    );
  });
});
