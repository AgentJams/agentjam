import { describe, expect, it, vi } from "vitest";
import type { SecretStub, Skill } from "../src/index.js";
import {
  AgentJamError,
  MemoryRelay,
  RequestRefusedError,
  secretConnection,
} from "../src/index.js";
import { datadogConnection } from "../src/platforms/datadog.js";
import { grafanaConnection } from "../src/platforms/grafana.js";
import { launch, type LaunchOptions } from "./helpers.js";
import { ScriptedRelay } from "./scriptedRelay.js";

const grafana = grafanaConnection({
  descriptions: { token: "A Viewer token" },
});

const statuspage = {
  provider: "statuspage",
  title: "Statuspage",
  auth: { type: "header", name: "X-Api-Key" },
  baseUrl: "https://api.statuspage.io/v1",
  probe: "/pages",
} as const;

const investigateSkill = (connection = grafana): Skill => ({
  name: "investigate",
  description: "Investigates an alert",
  connections: [connection],
});

const describeRefusal = (error: unknown) =>
  error instanceof RequestRefusedError
    ? `${error.name} ${error.reason}`
    : String(error);

/** Connects a "factory" executor whose skill holds a Grafana credential, and an "alice" to send it tasks. */
const setup = async (
  stub: SecretStub | undefined,
  executor: Partial<LaunchOptions> = {},
) => {
  const relay = new ScriptedRelay({ secrets: stub ? { grafana: stub } : {} });

  await launch({
    name: "factory",
    network: relay,
    skills: [investigateSkill()],
    onTask: async (task) => {
      const response = await task.connectionFetch(grafana)("/api/search");
      return `${response.status} ${await response.text()}`;
    },
    ...executor,
  });

  const requester = await launch({ name: "alice", network: relay });

  const investigate = async () => {
    const task = await requester.propose("factory", "Why is CPU high?", {
      skill: "investigate",
    });
    const [artifact] = await task.result();

    return artifact?.type === "text" ? artifact.text : undefined;
  };

  return { relay, investigate };
};

describe("secretConnection", () => {
  it("declares a custom provider's spec, descriptions and allowed requests", () => {
    const allow = [{ method: "PUT" as const, path: "/pages/*/incidents/*" }];

    expect(
      secretConnection({
        ...statuspage,
        descriptions: { apiKey: "An API key of a Statuspage team member" },
        allow,
      }),
    ).toEqual({
      kind: "secret",
      provider: "statuspage",
      descriptions: { apiKey: "An API key of a Statuspage team member" },
      allow,
      spec: {
        title: "Statuspage",
        auth: { type: "header", name: "X-Api-Key" },
        baseUrl: "https://api.statuspage.io/v1",
        probe: "/pages",
      },
    });
  });

  it("sends an empty spec when the provider takes every default", () => {
    expect(secretConnection({ provider: "statuspage" })).toEqual({
      kind: "secret",
      provider: "statuspage",
      spec: {},
    });
  });

  it.each([
    ["a provider that isn't a name", { provider: "Statuspage!" }],
    ["a provider with a preset", { provider: "grafana" }],
    ["an empty title", { title: "" }],
    ["an unknown auth type", { auth: { type: "basic" } }],
    ["a header that isn't a name", { auth: { type: "header", name: "X Key" } }],
    ["a base URL that isn't a URL", { baseUrl: "statuspage" }],
    ["a base URL over plain http", { baseUrl: "http://api.statuspage.io" }],
    ["a base URL with a query", { baseUrl: "https://api.statuspage.io?v=1" }],
    ["a relative probe path", { probe: "pages" }],
    ["a probe path with a dot segment", { probe: "/pages/.." }],
    ["a description of a field it lacks", { descriptions: { token: "" } }],
    ["an unknown method", { allow: [{ method: "TRACE", path: "/api" }] }],
    ["a relative path", { allow: [{ method: "GET", path: "api/search" }] }],
    ["a query", { allow: [{ method: "GET", path: "/api/search?q=1" }] }],
    ["a dot segment", { allow: [{ method: "GET", path: "/api/../admin" }] }],
  ])("refuses %s", (_case, change) => {
    expect(() =>
      secretConnection({ ...statuspage, ...change } as Parameters<
        typeof secretConnection
      >[0]),
    ).toThrow(AgentJamError);
  });

  it("points a provider with a preset to it", () => {
    expect(() => secretConnection({ provider: "datadog" })).toThrow(
      "Connect to datadog with datadogConnection()",
    );
  });

  it("types descriptions by the fields its auth type asks for", () => {
    expect(() =>
      // @ts-expect-error A bearer credential has no token field.
      secretConnection({ provider: "statuspage", descriptions: { token: "" } }),
    ).toThrow('The statuspage connection has no "token" field to describe');
  });

  it("advertises a custom connection's kind, allowlist and spec on the agent's card", async () => {
    const network = new MemoryRelay();
    const allow = [{ method: "GET" as const, path: "/pages/**" }];

    await launch({
      name: "factory",
      network,
      skills: [investigateSkill(secretConnection({ ...statuspage, allow }))],
    });

    const requester = await launch({ name: "alice", network });

    const [found] = await requester.find({ skill: "investigate" });

    expect(found?.skills[0]?.connections).toEqual([
      {
        kind: "secret",
        provider: "statuspage",
        scopes: {},
        allow,
        spec: {
          title: "Statuspage",
          auth: { type: "header", name: "X-Api-Key" },
          baseUrl: "https://api.statuspage.io/v1",
          probe: "/pages",
        },
      },
    ]);
  });

  it("advertises a preset's descriptions on the agent's card", async () => {
    const network = new MemoryRelay();

    await launch({ name: "factory", network, skills: [investigateSkill()] });
    const requester = await launch({ name: "alice", network });

    const [found] = await requester.find({ skill: "investigate" });

    expect(found?.skills[0]?.connections).toEqual([
      {
        kind: "secret",
        provider: "grafana",
        scopes: {},
        descriptions: { token: "A Viewer token" },
      },
    ]);
  });
});

describe("a secret connection", () => {
  it("sends a task's requests through the platform to the credential's base URL", async () => {
    const fetch = vi.fn<(request: Request) => Response>(
      () => new Response('{"hits":3}'),
    );
    const { investigate } = await setup({
      baseUrl: "https://acme.grafana.net",
      fetch,
    });

    await expect(investigate()).resolves.toBe('200 {"hits":3}');

    const [request] = fetch.mock.calls[0]!;
    expect(request.url).toBe("https://acme.grafana.net/api/search");
    expect(request.method).toBe("GET");
  });

  it("passes the method, headers and body of a request", async () => {
    const fetch = vi.fn<(request: Request) => Promise<Response>>(
      async (request) =>
        new Response(`${request.method} ${await request.text()}`),
    );
    const { investigate } = await setup(
      { baseUrl: "https://tools.acme.com/grafana", fetch },
      {
        onTask: async (task) => {
          const send = task.connectionFetch(grafana);
          const response = await send(
            new Request("https://tools.acme.com/grafana/api/ds/query", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: '{"queries":[]}',
            }),
          );

          return response.text();
        },
      },
    );

    await expect(investigate()).resolves.toBe('POST {"queries":[]}');

    const [request] = fetch.mock.calls[0]!;
    expect(request.url).toBe("https://tools.acme.com/grafana/api/ds/query");
    expect(request.headers.get("content-type")).toBe("application/json");
  });

  it("gives a task the non-secret fields the human entered", async () => {
    const config = { baseUrl: "https://acme.grafana.net" };
    const { investigate } = await setup(
      { config },
      {
        onTask: async (task) =>
          JSON.stringify(await task.connectionConfig(grafana)),
      },
    );

    await expect(investigate()).resolves.toBe(JSON.stringify(config));
  });

  it("defaults the config to the stub's base URL", async () => {
    const { investigate } = await setup(
      {},
      {
        onTask: async (task) =>
          JSON.stringify(await task.connectionConfig(grafana)),
      },
    );

    await expect(investigate()).resolves.toBe(
      JSON.stringify({ baseUrl: "https://grafana.test/" }),
    );
  });

  it("never hands the agent the credential as a token", async () => {
    const { investigate } = await setup(
      {},
      {
        onTask: async (task) =>
          task
            // @ts-expect-error A secret connection has no token to get.
            .credentials(grafana)
            .then(JSON.stringify, (error: unknown) => String(error)),
      },
    );

    await expect(investigate()).resolves.toContain("connectionFetch()");
  });

  it("sends a custom provider's requests to the base URL the human entered", async () => {
    const custom = secretConnection(statuspage);

    const fetch = vi.fn<(request: Request) => Response>(
      () => new Response("[]"),
    );

    const relay = new MemoryRelay({
      secrets: { statuspage: { baseUrl: statuspage.baseUrl, fetch } },
    });

    await launch({
      name: "factory",
      network: relay,
      skills: [investigateSkill(custom)],
      onTask: async (task) => {
        const response = await task.connectionFetch(custom)("/pages");
        return `${response.status} ${await response.text()}`;
      },
    });

    const requester = await launch({ name: "alice", network: relay });

    const task = await requester.propose("factory", "List pages", {
      skill: "investigate",
    });
    const [artifact] = await task.result();

    expect(artifact).toMatchObject({ text: "200 []" });
    expect(fetch.mock.calls[0]![0].url).toBe(
      "https://api.statuspage.io/v1/pages",
    );
  });

  it("passes the relay's refusal of a request on to the task", async () => {
    const fetch = vi.fn<(request: Request) => Response>();
    const { relay, investigate } = await setup(
      { fetch },
      {
        onTask: async (task) =>
          task
            .connectionFetch(grafana)("/api/admin/users")
            .then(() => "sent", describeRefusal),
      },
    );

    relay.refuseNextRequest(
      new RequestRefusedError(
        "grafana",
        "unlisted_request",
        "The skill's grafana connection doesn't allow GET /api/admin/users",
      ),
    );

    await expect(investigate()).resolves.toBe(
      "RequestRefusedError unlisted_request",
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses a provider the skill declares no secret connection to", async () => {
    const { investigate } = await setup(
      {},
      {
        onTask: async (task) => {
          try {
            task.connectionFetch(datadogConnection());
            return "sent";
          } catch (error) {
            return String(error);
          }
        },
      },
    );

    await expect(investigate()).resolves.toContain(
      "declares no datadog connection",
    );
  });

  it("refuses a provider the relay holds no stub for", async () => {
    const { investigate } = await setup(undefined);

    await expect(investigate()).rejects.toThrow(
      "pass a stub for it in secrets",
    );
  });

  it("gives a trigger's onScheduleActive the same access", async () => {
    const reached = Promise.withResolvers<string>();
    const fetch = vi.fn<(request: Request) => Response>(
      () => new Response("alerts"),
    );
    const relay = new MemoryRelay({
      secrets: { grafana: { baseUrl: "https://acme.grafana.net", fetch } },
    });

    await launch({
      name: "factory",
      network: relay,
      onTask: () => "investigated",
      skills: [
        {
          ...investigateSkill(),
          triggers: {
            alert: {
              description: "An alert fires",
              config: { type: "object" },
              onScheduleActive: async (
                _schedule,
                { connectionFetch, connectionConfig },
              ) => {
                const { baseUrl } = await connectionConfig(grafana);
                const response = await connectionFetch(grafana)(
                  "/api/alertmanager/grafana/api/v2/alerts",
                );
                reached.resolve(`${baseUrl} ${await response.text()}`);
              },
            },
          },
        },
      ],
    });

    const requester = await launch({ name: "alice", network: relay });
    const schedule = await requester.schedule("factory", "Watch alerts", {
      skill: "investigate",
      trigger: { name: "alert", config: {} },
    });

    await expect(reached.promise).resolves.toBe(
      "https://acme.grafana.net/ alerts",
    );
    await schedule.end();
  });
});
