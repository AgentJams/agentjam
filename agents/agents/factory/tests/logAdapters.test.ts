import { describe, expect, it } from "vitest";
import { DatadogLogAdapter } from "../src/logs/adapters/datadog.js";
import { PostHogLogAdapter } from "../src/logs/adapters/posthog.js";
import { SplunkLogAdapter } from "../src/logs/adapters/splunk.js";
import { createLogAdapter } from "../src/logs/commands.js";
import type { LogSearch } from "../src/logs/types.js";
import { ProviderRequestError } from "../src/telemetry/utils.js";
import { fakeFetch, fixture, onlyRequest } from "./fakes.js";

const FROM = new Date("2026-11-18T05:00:00.000Z");

const TO = new Date("2026-11-18T06:00:00.000Z");

const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";

const SEARCH: LogSearch = {
  query: 'sourcetype="checkout:app" ERROR',
  from: FROM,
  to: TO,
  limit: 2,
};

describe("SplunkLogAdapter", () => {
  const SPLUNK_CONFIG = {
    baseUrl: "https://acme.splunkcloud.com:8089",
    index: "main",
  };

  const splunk = () => {
    const { fetch, requests } = fakeFetch([
      {
        method: "POST",
        path: "/services/search/jobs",
        body: fixture("splunk-oneshot"),
      },
    ]);

    return {
      adapter: new SplunkLogAdapter({ fetch, config: SPLUNK_CONFIG }),
      requests,
    };
  };

  it("runs a oneshot search over the time range, ending with a head of the limit", async () => {
    const { adapter, requests } = splunk();

    await adapter.search({ ...SEARCH, traceId: TRACE_ID });

    const request = onlyRequest(requests);
    const form = new URLSearchParams(request.body);

    expect(request.url.href).toBe(
      "https://acme.splunkcloud.com:8089/services/search/jobs",
    );

    expect(request.headers.get("authorization")).toBeNull();

    expect(Object.fromEntries(form)).toEqual({
      search: `search index=main (sourcetype="checkout:app" ERROR) "${TRACE_ID}" | head 2`,
      exec_mode: "oneshot",
      earliest_time: "1794978000.000",
      latest_time: "1794981600.000",
      count: "2",
      output_mode: "json",
    });
  });

  it("reads each result's time, raw event, level and trace, keeping its non-internal fields", async () => {
    const { adapter } = splunk();

    const [error, info] = await adapter.search(SEARCH);

    expect(error).toEqual({
      id: "412:1928374",
      timestamp: new Date("2026-11-18T05:59:58.123Z"),
      message: expect.stringContaining("payment provider timed out"),
      level: "ERROR",
      service: undefined,
      traceId: TRACE_ID,
      attributes: {
        host: "checkout-7d9f8b6c5-x2x4z",
        index: "main",
        linecount: "1",
        log_level: "ERROR",
        source: "/var/log/checkout/app.log",
        sourcetype: "checkout:app",
        splunk_server: "idx-i-0a1b2c3d4e5f.acme.splunkcloud.com",
        trace_id: TRACE_ID,
      },
    });

    expect(info?.level).toBeUndefined();
    expect(info?.traceId).toBeUndefined();
  });

  it.each([
    "error | delete",
    "error [| outputlookup users.csv]",
    "`dangerous_macro`",
  ])(
    "refuses the query %s, which would run more than a search",
    async (query) => {
      const { adapter, requests } = splunk();

      await expect(adapter.search({ ...SEARCH, query })).rejects.toThrow(
        RangeError,
      );

      expect(requests).toHaveLength(0);
    },
  );

  it("allows pipes and brackets inside quoted terms", async () => {
    const { adapter, requests } = splunk();

    await adapter.search({ ...SEARCH, query: '"a | b" "[x]"' });

    expect(requests).toHaveLength(1);
  });

  it("searches the role's default indexes when no index is configured", async () => {
    const { fetch, requests } = fakeFetch([
      {
        method: "POST",
        path: "/services/search/jobs",
        body: { results: [] },
      },
    ]);

    await new SplunkLogAdapter({
      fetch,
      config: { baseUrl: SPLUNK_CONFIG.baseUrl },
    }).search({ from: FROM, to: TO, limit: 5 });

    expect(new URLSearchParams(onlyRequest(requests).body).get("search")).toBe(
      "search | head 5",
    );
  });

  it("throws the provider's error status", async () => {
    const { fetch } = fakeFetch([
      {
        method: "POST",
        path: "/services/search/jobs",
        status: 401,
        body: {
          messages: [{ type: "WARN", text: "call not properly authenticated" }],
        },
      },
    ]);

    const search = new SplunkLogAdapter({
      fetch,
      config: SPLUNK_CONFIG,
    }).search(SEARCH);

    await expect(search).rejects.toThrow(ProviderRequestError);
    await expect(search).rejects.toMatchObject({ status: 401 });
  });
});

describe("PostHogLogAdapter", () => {
  const POSTHOG_CONFIG = { host: "https://eu.posthog.com", projectId: "4521" };

  const posthog = () => {
    const { fetch, requests } = fakeFetch([
      {
        method: "POST",
        path: "/api/projects/4521/logs/query/",
        body: fixture("posthog-logs-query"),
      },
    ]);

    return {
      adapter: new PostHogLogAdapter({ fetch, config: POSTHOG_CONFIG }),
      requests,
    };
  };

  it("queries the project's logs with a text match and a trace filter, newest first", async () => {
    const { adapter, requests } = posthog();

    await adapter.search({ ...SEARCH, query: "timed out", traceId: TRACE_ID });

    expect(JSON.parse(onlyRequest(requests).body)).toEqual({
      query: {
        dateRange: {
          date_from: "2026-11-18T05:00:00.000Z",
          date_to: "2026-11-18T06:00:00.000Z",
        },
        orderBy: "latest",
        limit: 2,
        searchTerm: "timed out",
        filterGroup: [
          { key: "trace_id", type: "log", operator: "exact", value: TRACE_ID },
        ],
      },
    });
  });

  it("leaves out the text match and trace filter when the search has neither", async () => {
    const { adapter, requests } = posthog();

    await adapter.search({ from: FROM, to: TO, limit: 2 });

    expect(JSON.parse(onlyRequest(requests).body).query).not.toHaveProperty(
      "searchTerm",
    );

    expect(JSON.parse(onlyRequest(requests).body).query).not.toHaveProperty(
      "filterGroup",
    );
  });

  it("reads each entry's body, severity and service, dropping the zero trace id PostHog pads with", async () => {
    const { adapter } = posthog();

    const [error, warning] = await adapter.search(SEARCH);

    expect(error).toEqual({
      id: "019a95f2-7c1e-7d3a-9b0e-5f1c2d3e4a5b",
      timestamp: new Date("2026-11-18T05:59:58.123Z"),
      message: "payment provider timed out after 30000ms",
      level: "error",
      service: "checkout",
      traceId: "4BF92F3577B34DA6A3CE929D0E0E4736",
      attributes: {
        "service.name": "checkout",
        "k8s.pod.name": "checkout-7d9f8b6c5-x2x4z",
        "order.id": "8812",
        "payment.provider": "stripe",
      },
    });

    expect(warning?.traceId).toBeUndefined();
  });
});

const stubDatadogLogAdapter = () => {
  const { fetch, requests } = fakeFetch([
    {
      method: "POST",
      path: "/api/v2/logs/events/search",
      body: fixture("datadog-logs-search"),
    },
  ]);

  return {
    adapter: new DatadogLogAdapter({
      fetch,
      config: { site: "datadoghq.eu" },
    }),
    requests,
  };
};

describe("DatadogLogAdapter", () => {
  it("searches the site's logs with the query and trace, newest first", async () => {
    const { adapter, requests } = stubDatadogLogAdapter();

    await adapter.search({
      ...SEARCH,
      query: "service:checkout status:error",
      traceId: "5466219327465375542",
    });

    const request = onlyRequest(requests);

    expect(request.url.href).toBe(
      "https://api.datadoghq.eu/api/v2/logs/events/search",
    );

    expect(JSON.parse(request.body)).toEqual({
      filter: {
        query: "(service:checkout status:error) trace_id:5466219327465375542",
        from: String(FROM.getTime()),
        to: String(TO.getTime()),
      },
      sort: "-timestamp",
      page: { limit: 2 },
    });
  });

  it("searches every log when the search has neither a query nor a trace", async () => {
    const { adapter, requests } = stubDatadogLogAdapter();

    await adapter.search({ from: FROM, to: TO, limit: 2 });

    expect(JSON.parse(onlyRequest(requests).body).filter.query).toBe("*");
  });

  it("reads each log's message, status, service and trace id", async () => {
    const { adapter } = stubDatadogLogAdapter();

    const [log] = await adapter.search(SEARCH);

    expect(log).toEqual({
      id: expect.any(String),
      timestamp: new Date("2026-11-18T05:59:58.123Z"),
      message: "payment provider timed out after 30000ms",
      level: "error",
      service: "checkout",
      traceId: "5466219327465375542",
      attributes: expect.objectContaining({
        host: "i-0a1b2c3d4e5f67890",
        tags: ["env:prod", "service:checkout", "version:2026.11.17"],
        http: { status_code: 504 },
      }),
    });
  });
});

describe("createLogAdapter", () => {
  const { fetch } = fakeFetch([]);

  it("creates each provider's adapter", () => {
    expect(
      createLogAdapter({
        provider: "splunk",
        fetch,
        config: { baseUrl: "https://acme.splunkcloud.com:8089" },
      }),
    ).toBeInstanceOf(SplunkLogAdapter);

    expect(
      createLogAdapter({
        provider: "posthog",
        fetch,
        config: { host: "https://us.posthog.com", projectId: "1" },
      }),
    ).toBeInstanceOf(PostHogLogAdapter);

    expect(
      createLogAdapter({
        provider: "datadog",
        fetch,
        config: { site: "datadoghq.com" },
      }),
    ).toBeInstanceOf(DatadogLogAdapter);
  });

  it.each<[string, Partial<LogSearch>]>([
    ["a from after its to", { from: TO, to: FROM }],
    ["a limit of zero", { limit: 0 }],
    ["a limit over the maximum", { limit: 1_001 }],
    ["a trace id that isn't one", { traceId: 'abc" OR *' }],
  ])("refuses a search with %s before sending it", async (_, overrides) => {
    const { fetch: trackedFetch, requests } = fakeFetch([]);

    const adapter = createLogAdapter({
      provider: "datadog",
      fetch: trackedFetch,
      config: { site: "datadoghq.com" },
    });

    await expect(adapter.search({ ...SEARCH, ...overrides })).rejects.toThrow(
      RangeError,
    );

    expect(requests).toHaveLength(0);
  });
});
