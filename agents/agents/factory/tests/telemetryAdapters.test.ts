import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatadogTelemetryAdapter } from "../src/telemetry/adapters/datadog.js";
import { GrafanaTelemetryAdapter } from "../src/telemetry/adapters/grafana.js";
import { createTelemetryAdapter } from "../src/telemetry/commands.js";
import { parseGrafanaMatchers } from "../src/telemetry/utils.js";
import { fakeFetch, fixture, onlyRequest, withSearchParam } from "./fakes.js";

const NOW = new Date("2026-11-18T06:00:00.000Z");

const SINCE = new Date("2026-11-18T05:00:00.000Z");

const METRIC_QUERY = {
  query: "avg:system.cpu.user{service:checkout} by {host}",
  from: SINCE,
  to: NOW,
};

const DATADOG_CONFIG = { site: "datadoghq.eu" } as const;

const GRAFANA_CONFIG = {
  url: "https://acme.grafana.net",
  prometheusDatasourceUid: "prometheus-main",
};

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});

afterEach(() => {
  vi.useRealTimers();
});

const stubDatadogAdapter = () => {
  const { fetch, requests } = fakeFetch([
    {
      method: "GET",
      path: "/api/v1/monitor/1234567",
      body: fixture("datadog-monitor"),
    },
    {
      method: "GET",
      path: "/api/v2/events",
      matches: withSearchParam("page[cursor]", null),
      body: fixture("datadog-events"),
    },
    {
      method: "GET",
      path: "/api/v2/events",
      body: fixture("datadog-events-last-page"),
    },
    {
      method: "GET",
      path: "/api/v1/query",
      body: fixture("datadog-metrics-query"),
    },
  ]);

  return {
    adapter: new DatadogTelemetryAdapter({ fetch, config: DATADOG_CONFIG }),
    requests,
  };
};

describe("DatadogTelemetryAdapter", () => {
  it("reads a monitor's overall state as its latest alert", async () => {
    const { adapter, requests } = stubDatadogAdapter();

    const alert = await adapter.getAlert("1234567");

    expect(onlyRequest(requests).url.href).toBe(
      "https://api.datadoghq.eu/api/v1/monitor/1234567",
    );

    expect(alert).toEqual({
      id: "datadog:1234567:Alert-1794978600000",
      provider: "datadog",
      ruleId: "1234567",
      title: "High CPU on checkout",
      status: "firing",
      severity: "critical",
      message: "CPU usage is above 90% on checkout",
      changedAt: new Date("2026-11-18T05:10:00.000Z"),
      url: "https://app.datadoghq.eu/monitors/1234567",
      labels: { service: "checkout", env: "prod", team: "payments" },
      query: "avg(last_5m):avg:system.cpu.user{service:checkout} > 90",
    });
  });

  it("inspects a monitor by its query, without telling whether it returns data", async () => {
    const { adapter } = stubDatadogAdapter();

    await expect(adapter.inspectRule("1234567")).resolves.toEqual({
      query: "avg(last_5m):avg:system.cpu.user{service:checkout} > 90",
      returnsData: undefined,
    });
  });

  it("pages through monitor transition events, oldest first, within the scope", async () => {
    const { adapter, requests } = stubDatadogAdapter();

    await adapter.listAlerts(SINCE, "service:checkout AND env:prod");

    expect(
      requests.map(({ url }) => Object.fromEntries(url.searchParams)),
    ).toEqual([
      {
        "filter[query]":
          'source:alert @monitor.transition.transition_type:("alert" OR "warning" OR "alert recovery" OR "warning recovery") (service:checkout AND env:prod)',
        "filter[from]": "1794978000000",
        sort: "timestamp",
        "page[limit]": "1000",
      },
      {
        "filter[query]":
          'source:alert @monitor.transition.transition_type:("alert" OR "warning" OR "alert recovery" OR "warning recovery") (service:checkout AND env:prod)',
        "filter[from]": "1794978000000",
        sort: "timestamp",
        "page[limit]": "1000",
        "page[cursor]": "eyJhZnRlciI6IkF3QUFBWk94UjFiUiJ9",
      },
    ]);
  });

  it("identifies each transition by its monitor and event, leaving out renotifications", async () => {
    const { adapter } = stubDatadogAdapter();

    const alerts = await adapter.listAlerts(SINCE);

    expect(
      alerts.map(({ id, status, severity }) => ({ id, status, severity })),
    ).toEqual([
      {
        id: "datadog:1234567:7790000000000000001",
        status: "firing",
        severity: "critical",
      },
      {
        id: "datadog:1234567:7790000000000000003",
        status: "resolved",
        severity: "info",
      },
      {
        id: "datadog:7654321:7790000000000000004",
        status: "firing",
        severity: "warning",
      },
    ]);

    expect(alerts[0]).toMatchObject({
      ruleId: "1234567",
      title: "[Triggered on {service:checkout}] High CPU on checkout",
      changedAt: new Date("2026-11-18T05:10:00.000Z"),
      url: "https://app.datadoghq.eu/monitors/1234567",
      labels: { env: "prod", service: "checkout", monitor: "" },
    });
  });

  it("lists the events a search finds as deploys, through the events endpoint its alerts use", async () => {
    const { fetch, requests } = fakeFetch([
      {
        method: "GET",
        path: "/api/v2/events",
        body: {
          data: [
            {
              id: "deploy-1",
              type: "event",
              attributes: {
                timestamp: "2026-11-18T05:18:00.000Z",
                message: "Deployed checkout to production",
                tags: ["env:production", "version:checkout@4.2.1"],
                attributes: { title: "Deploy checkout" },
              },
            },
            {
              id: "deploy-2",
              type: "event",
              attributes: {
                timestamp: "2026-11-18T05:40:00.000Z",
                message: "Deployed cart",
                tags: [],
                attributes: { title: "Deploy cart 9f3c2ab" },
              },
            },
          ],
        },
      },
    ]);

    const adapter = new DatadogTelemetryAdapter({
      fetch,
      config: DATADOG_CONFIG,
    });

    const deploys = await adapter.listDeploys(SINCE, "source:github deploy");

    expect(onlyRequest(requests).url.pathname).toBe("/api/v2/events");

    expect(
      Object.fromEntries(onlyRequest(requests).url.searchParams),
    ).toMatchObject({
      "filter[query]": "source:github deploy",
      "filter[from]": "1794978000000",
    });

    expect(deploys).toEqual([
      {
        version: "checkout@4.2.1",
        deployedAt: new Date("2026-11-18T05:18:00.000Z"),
        environment: "production",
        source: "datadog",
      },
      {
        version: "Deploy cart 9f3c2ab",
        deployedAt: new Date("2026-11-18T05:40:00.000Z"),
        environment: undefined,
        source: "datadog",
      },
    ]);
  });

  it("queries a metric over the time range in seconds, skipping empty points", async () => {
    const { adapter, requests } = stubDatadogAdapter();

    const series = await adapter.queryMetric(METRIC_QUERY);

    expect(Object.fromEntries(onlyRequest(requests).url.searchParams)).toEqual({
      query: METRIC_QUERY.query,
      from: "1794978000",
      to: "1794981600",
    });

    expect(series).toEqual([
      {
        name: "avg:system.cpu.user{host:web-1,service:checkout}",
        labels: { host: "web-1", service: "checkout" },
        points: [
          { timestamp: new Date(1794978000000), value: 42.5 },
          { timestamp: new Date(1794978120000), value: 91.25 },
        ],
      },
    ]);
  });
});

const stubGrafanaAdapter = () => {
  const { fetch, requests } = fakeFetch([
    {
      method: "GET",
      path: "/api/v1/provisioning/alert-rules/fe1abc2de3",
      body: fixture("grafana-alert-rule"),
    },
    {
      method: "GET",
      path: "/api/alertmanager/grafana/api/v2/alerts",
      body: fixture("grafana-alertmanager-alerts"),
    },
    {
      method: "GET",
      path: "/api/datasources/proxy/uid/prometheus-main/api/v1/query_range",
      body: fixture("prometheus-query-range"),
    },
  ]);

  return {
    adapter: new GrafanaTelemetryAdapter({ fetch, config: GRAFANA_CONFIG }),
    requests,
  };
};

describe("GrafanaTelemetryAdapter", () => {
  it("lists the alerts that started firing since a time, identified by fingerprint and start", async () => {
    const { adapter, requests } = stubGrafanaAdapter();

    const alerts = await adapter.listAlerts(
      SINCE,
      'service="checkout",env=~"prod|staging"',
    );

    expect(onlyRequest(requests).url.search).toBe(
      `?${new URLSearchParams([
        ["active", "true"],
        ["silenced", "false"],
        ["inhibited", "false"],
        ["filter", 'service="checkout"'],
        ["filter", 'env=~"prod|staging"'],
      ])}`,
    );

    expect(alerts).toEqual([
      {
        id: "grafana:a1b2c3d4e5f60718:1794978750123:firing",
        provider: "grafana",
        ruleId: "fe1abc2de3",
        title: "CheckoutLatencyHigh",
        status: "firing",
        severity: "warning",
        message:
          "p99 latency is above 2s\n\nCheckout's p99 latency has been above 2s for 5 minutes.",
        changedAt: new Date("2026-11-18T05:12:30.123Z"),
        url: "https://acme.grafana.net/alerting/grafana/fe1abc2de3/view?orgId=1",
        labels: {
          alertname: "CheckoutLatencyHigh",
          grafana_folder: "Checkout",
          service: "checkout",
          severity: "Warning",
        },
      },
    ]);
  });

  it("reads a rule with its firing alert and its query", async () => {
    const { adapter, requests } = stubGrafanaAdapter();

    const alert = await adapter.getAlert("fe1abc2de3");

    expect(requests[1]?.url.searchParams.getAll("filter")).toEqual([
      '__alert_rule_uid__="fe1abc2de3"',
    ]);

    expect(alert).toMatchObject({
      id: "grafana:a1b2c3d4e5f60718:1794978750123:firing",
      ruleId: "fe1abc2de3",
      title: "Checkout latency high",
      status: "firing",
      query:
        'histogram_quantile(0.99, sum by (le) (rate(http_request_duration_seconds_bucket{service="checkout"}[5m])))',
    });
  });

  it("inspects a rule by running its query on the rule's own data source", async () => {
    const { fetch, requests } = fakeFetch([
      {
        method: "GET",
        path: "/api/v1/provisioning/alert-rules/fe1abc2de3",
        body: fixture("grafana-alert-rule"),
      },
      {
        method: "GET",
        path: "/api/datasources/proxy/uid/prometheus-main/api/v1/query_range",
        body: fixture("prometheus-query-range"),
      },
    ]);

    const adapter = new GrafanaTelemetryAdapter({
      fetch,
      config: { url: GRAFANA_CONFIG.url },
    });

    await expect(
      adapter.inspectRule("fe1abc2de3", { from: SINCE, to: NOW }),
    ).resolves.toEqual({
      query:
        'histogram_quantile(0.99, sum by (le) (rate(http_request_duration_seconds_bucket{service="checkout"}[5m])))',
      returnsData: true,
    });

    expect(requests[1]?.url.searchParams.get("start")).toBe(
      String(SINCE.getTime() / 1000),
    );
  });

  it.each([
    ["no series", { body: { data: { result: [] } } }, false],
    [
      "only empty series",
      { body: { data: { result: [{ metric: {}, values: [] }] } } },
      false,
    ],
    ["a failed query", { status: 400, body: { error: "bad_data" } }, undefined],
  ])(
    "tells from %s whether a rule's query returns data",
    async (_answer, response, returnsData) => {
      const { fetch } = fakeFetch([
        {
          method: "GET",
          path: "/api/v1/provisioning/alert-rules/fe1abc2de3",
          body: fixture("grafana-alert-rule"),
        },
        {
          method: "GET",
          path: "/api/datasources/proxy/uid/prometheus-main/api/v1/query_range",
          ...response,
        },
      ]);

      vi.spyOn(console, "warn").mockImplementation(() => {});

      const adapter = new GrafanaTelemetryAdapter({
        fetch,
        config: GRAFANA_CONFIG,
      });

      await expect(
        adapter.inspectRule("fe1abc2de3", { from: SINCE, to: NOW }),
      ).resolves.toMatchObject({ returnsData });
    },
  );

  it("runs PromQL range queries through the data source proxy, skipping NaN points", async () => {
    const { adapter, requests } = stubGrafanaAdapter();

    const series = await adapter.queryMetric({
      query: 'rate(http_requests_total{service="checkout"}[5m])',
      from: SINCE,
      to: NOW,
    });

    expect(Object.fromEntries(onlyRequest(requests).url.searchParams)).toEqual({
      query: 'rate(http_requests_total{service="checkout"}[5m])',
      start: "1794978000",
      end: "1794981600",
      step: "60",
    });

    expect(series).toEqual([
      {
        name: "http_requests_total",
        labels: { service: "checkout", code: "500" },
        points: [
          { timestamp: new Date(1794978000000), value: 1.5 },
          { timestamp: new Date(1794978120000), value: 2 },
        ],
      },
    ]);
  });

  it("refuses metric queries without a Prometheus data source", async () => {
    const { fetch } = fakeFetch([]);

    const adapter = new GrafanaTelemetryAdapter({
      fetch,
      config: { url: GRAFANA_CONFIG.url },
    });

    await expect(adapter.queryMetric(METRIC_QUERY)).rejects.toThrow(
      "no Prometheus data source",
    );
  });

  it("reads Alertmanager matchers and refuses anything else", () => {
    expect(
      parseGrafanaMatchers(
        'service="check\\"out", env =~ prod|staging,team!=ops',
      ),
    ).toEqual([
      ["service", "=", 'check"out'],
      ["env", "=~", "prod|staging"],
      ["team", "!=", "ops"],
    ]);

    expect(() => parseGrafanaMatchers("service:checkout")).toThrow(RangeError);
  });
});

describe("createTelemetryAdapter", () => {
  it("creates the adapter for the connection's provider", () => {
    const { fetch } = fakeFetch([]);

    expect(
      createTelemetryAdapter({
        provider: "datadog",
        fetch,
        config: DATADOG_CONFIG,
      }),
    ).toBeInstanceOf(DatadogTelemetryAdapter);

    expect(
      createTelemetryAdapter({
        provider: "grafana",
        fetch,
        config: GRAFANA_CONFIG,
      }),
    ).toBeInstanceOf(GrafanaTelemetryAdapter);
  });
});
