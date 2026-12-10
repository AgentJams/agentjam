import { startClock } from "@agentjam/lib-harness";
import { stubSandbox } from "@agentjam/lib-testing";
import type { Tool } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ZodType } from "zod";
import {
  EVIDENCE_BUDGET,
  LOG_PAGE_SIZE,
} from "../src/investigation/constants.js";
import {
  hasPullTools,
  investigationTools,
} from "../src/investigation/tools.js";
import type {
  Deploy,
  DeploySource,
  ErrorEventSource,
  PullContext,
  PullReport,
} from "../src/investigation/types.js";
import { DatadogLogAdapter } from "../src/logs/adapters/datadog.js";
import type { LogAdapter, LogRecord, LogSearch } from "../src/logs/types.js";
import { WORKSPACE_LAYOUT } from "../src/sandbox/constants.js";
import type {
  Alert,
  MetricSeries,
  TelemetryAdapter,
} from "../src/telemetry/types.js";
import { fakeFetch } from "./fakes.js";

const NOW = new Date("2026-11-18T06:00:00.000Z");

const ALERT: Alert = {
  id: "grafana:a1b2c3d4e5f60718:1794978750123:firing",
  provider: "grafana",
  ruleId: "fe1abc2de3",
  title: "CheckoutLatencyHigh",
  status: "firing",
  severity: "warning",
  message: "p99 latency is above 2s",
  changedAt: new Date("2026-11-18T05:12:30.123Z"),
  labels: { service: "checkout" },
};

const OLDER_ALERT: Alert = {
  ...ALERT,
  id: "older",
  changedAt: new Date("2026-11-18T04:00:00.000Z"),
};

const DEPLOY: Deploy = {
  version: "checkout@4.2.1",
  deployedAt: new Date("2026-11-18T05:18:00.000Z"),
  environment: "production",
  source: "sentry",
};

const pullContext = (
  workspace: PullContext["workspace"],
  startedAt = NOW.getTime(),
): PullContext => ({
  workspace,
  signal: new AbortController().signal,
  clock: startClock(EVIDENCE_BUDGET, EVIDENCE_BUDGET.pricedAt, startedAt),
  steps: { used: 1, max: 150 },
  closingTool: "finish",
  alerts: new Map(),
  deploys: new Map(),
});

const call = async (tool: Tool | undefined, input: unknown) => {
  if (tool?.execute === undefined) {
    throw new Error("The tool isn't built");
  }

  return (await tool.execute(input, {
    toolCallId: "call-1",
    messages: [],
    context: {},
  })) as string;
};

const run = async (tool: Tool | undefined, input: unknown) => {
  const output = await call(tool, input);

  return JSON.parse(output.slice(0, output.lastIndexOf("\n"))) as PullReport;
};

const accepts = (tool: Tool | undefined, input: unknown) => {
  if (tool === undefined) {
    throw new Error("The tool isn't built");
  }

  return (tool.inputSchema as ZodType).safeParse(input).success;
};

const fakeTelemetry = (series: MetricSeries[] = []) =>
  ({
    getAlert: vi.fn(async () => ALERT),
    inspectRule: vi.fn(async () => ({
      query: ALERT.query,
      returnsData: true,
    })),
    listAlerts: vi.fn(async () => [OLDER_ALERT, ALERT]),
    queryMetric: vi.fn(async () => series),
  }) satisfies TelemetryAdapter;

const fakeLogs = (
  count: number,
  message: (index: number) => string = (index) => `request ${index}`,
) => {
  const records: LogRecord[] = Array.from({ length: count }, (_, index) => ({
    timestamp: new Date(NOW.getTime() - (count - index) * 1000),
    level: index % 50 === 0 ? "error" : "info",
    service: "checkout",
    message: message(index),
    attributes: { index },
  }));

  return {
    search: vi.fn(async ({ from, to, limit }: LogSearch) =>
      records
        .filter(({ timestamp }) => timestamp >= from && timestamp <= to)
        .slice(-limit)
        .toReversed(),
    ),
  } satisfies LogAdapter;
};

const file = (files: Map<string, string | Uint8Array>, path: string) => {
  const stored = files.get(`${WORKSPACE_LAYOUT.project}/${path}`);

  if (typeof stored !== "string") {
    throw new Error(`No text file at ${path}`);
  }

  return stored;
};

const jsonLines = (text: string) =>
  text
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("investigationTools", () => {
  it("builds only the tools of connected providers, describing only their languages", () => {
    const { workspace } = stubSandbox();
    const { fetch } = fakeFetch([]);
    const context = pullContext(workspace);

    const tools = investigationTools(
      {
        logs: {
          datadog: new DatadogLogAdapter({
            fetch,
            config: { site: "datadoghq.com" },
          }),
        },
      },
      context,
    );

    expect(Object.keys(tools)).toEqual(["searchLogs"]);
    expect(tools.searchLogs?.description).not.toContain("Splunk");

    expect(tools.searchLogs?.description).toContain(
      "Datadog log search syntax",
    );

    expect(
      accepts(tools.searchLogs, { provider: "datadog", name: "errors" }),
    ).toBe(true);

    expect(
      accepts(tools.searchLogs, { provider: "splunk", name: "errors" }),
    ).toBe(false);

    expect(
      Object.keys(
        investigationTools(
          { telemetry: { grafana: fakeTelemetry() } },
          context,
        ),
      ),
    ).toEqual(["getAlert", "listAlerts", "queryMetric"]);

    const errorEvents: ErrorEventSource = {
      listEvents: async () => ({ events: [], complete: true }),
    };

    const deploys: DeploySource = { listDeploys: async () => [] };

    expect(
      Object.keys(
        investigationTools(
          { errorEvents, deploys: { sentry: deploys } },
          context,
        ),
      ),
    ).toEqual(["listSentryEvents", "listDeploys"]);

    expect(Object.keys(investigationTools({}, context))).toEqual([]);
    expect(hasPullTools({})).toBe(false);
    expect(hasPullTools({ logs: {}, telemetry: {}, deploys: {} })).toBe(false);
    expect(hasPullTools({ errorEvents })).toBe(true);
  });

  it("pages through every log a search matches into a file, returning only its count, schema and samples", async () => {
    const { workspace, files } = stubSandbox();
    const logs = fakeLogs(2_500, (index) => `${index} ${"x".repeat(5_000)}`);

    const output = await call(
      investigationTools({ logs: { splunk: logs } }, pullContext(workspace))
        .searchLogs,
      {
        provider: "splunk",
        name: "../Checkout Errors",
        query: "service=checkout",
        from: "2026-11-18T05:00:00Z",
      },
    );

    const report = JSON.parse(
      output.slice(0, output.lastIndexOf("\n")),
    ) as PullReport;

    const written = jsonLines(
      file(files, "evidence/logs/checkout-errors.jsonl"),
    );

    expect(logs.search).toHaveBeenCalledTimes(3);

    expect(logs.search.mock.calls.map(([{ limit }]) => limit)).toEqual([
      LOG_PAGE_SIZE,
      LOG_PAGE_SIZE,
      LOG_PAGE_SIZE,
    ]);

    expect(logs.search.mock.calls[0]?.[0]).toMatchObject({
      query: "service=checkout",
      from: new Date("2026-11-18T05:00:00Z"),
      to: NOW,
    });

    expect(written).toHaveLength(2_500);

    expect(written.map(({ attributes }) => attributes.index)).toEqual(
      Array.from({ length: 2_500 }, (_, index) => index),
    );

    expect(written[0].message).toHaveLength("0 ".length + 5_000);

    expect(report).toMatchObject({
      file: "evidence/logs/checkout-errors.jsonl",
      rows: 2_500,
      schema: expect.stringContaining("timestamp"),
    });

    expect(report.note).toBeUndefined();
    expect(report.samples).toHaveLength(3);
    expect(output.length).toBeLessThan(3_000);

    expect(output).toMatch(
      /\[0:00 used, target 8:00, ceiling 15:00; step 1 of 150\]$/,
    );
  });

  it("says so when a pull stops before the whole result set", async () => {
    const { workspace, files } = stubSandbox();

    const sameInstant: LogRecord[] = Array.from(
      { length: LOG_PAGE_SIZE },
      (_, index) => ({
        timestamp: new Date("2026-11-18T05:30:00.000Z"),
        id: `log-${index}`,
        message: `burst ${index}`,
        attributes: {},
      }),
    );

    const logs = {
      search: vi.fn(async () => sameInstant),
    } satisfies LogAdapter;

    const report = await run(
      investigationTools({ logs: { datadog: logs } }, pullContext(workspace))
        .searchLogs,
      { provider: "datadog", name: "burst" },
    );

    expect(logs.search).toHaveBeenCalledTimes(2);
    expect(report.rows).toBe(LOG_PAGE_SIZE);
    expect(report.note).toContain("holds only the newest logs");

    expect(jsonLines(file(files, "evidence/logs/burst.jsonl"))).toHaveLength(
      LOG_PAGE_SIZE,
    );
  });

  it("keeps every alert it reads in one file, oldest first", async () => {
    const { workspace, files } = stubSandbox();
    const telemetry = fakeTelemetry();

    const tools = investigationTools(
      { telemetry: { grafana: telemetry } },
      pullContext(workspace),
    );

    const read = await run(tools.getAlert, {
      provider: "grafana",
      ruleId: "fe1abc2de3",
    });

    expect(read).toMatchObject({ file: "evidence/alerts.json", rows: 1 });

    expect(read.samples).toEqual([
      expect.objectContaining({
        id: ALERT.id,
        changedAt: "2026-11-18T05:12:30.123Z",
      }),
    ]);

    const listed = await run(tools.listAlerts, { provider: "grafana" });

    expect(telemetry.getAlert).toHaveBeenCalledWith("fe1abc2de3");

    expect(telemetry.listAlerts).toHaveBeenCalledWith(
      new Date("2026-11-17T06:00:00.000Z"),
    );

    expect(listed.rows).toBe(2);

    expect(
      JSON.parse(file(files, "evidence/alerts.json")).map(
        ({ id }: Alert) => id,
      ),
    ).toEqual(["older", ALERT.id]);
  });

  it("writes every point of a metric as CSV, naming its series", async () => {
    const { workspace, files } = stubSandbox();

    const points = Array.from({ length: 120 }, (_, index) => ({
      timestamp: new Date(NOW.getTime() - (120 - index) * 60_000),
      value: index,
    }));

    const telemetry = fakeTelemetry([
      { name: "cpu", labels: { host: "web-1" }, points },
      { name: "cpu", labels: { host: 'web "2"' }, points: points.slice(0, 2) },
    ]);

    const report = await run(
      investigationTools(
        { telemetry: { datadog: telemetry } },
        pullContext(workspace),
      ).queryMetric,
      {
        provider: "datadog",
        name: "cpu",
        query: "avg:system.cpu.user{*} by {host}",
        from: "2026-11-18T04:00:00Z",
        to: "2026-11-18T06:00:00Z",
      },
    );

    expect(telemetry.queryMetric).toHaveBeenCalledWith({
      query: "avg:system.cpu.user{*} by {host}",
      from: new Date("2026-11-18T04:00:00Z"),
      to: new Date("2026-11-18T06:00:00Z"),
    });

    const lines = file(files, "evidence/metrics/cpu.csv").trimEnd().split("\n");

    expect(lines).toHaveLength(1 + 120 + 2);
    expect(lines[0]).toBe("timestamp,series,value");

    expect(lines[1]).toBe(
      `${points[0]?.timestamp.toISOString()},cpu{host=web-1},0`,
    );

    expect(lines[120]).toBe(
      `${points[119]?.timestamp.toISOString()},cpu{host=web-1},119`,
    );

    expect(lines[121]).toBe(
      `${points[0]?.timestamp.toISOString()},"cpu{host=web ""2""}",0`,
    );

    expect(report).toMatchObject({
      file: "evidence/metrics/cpu.csv",
      rows: 122,
    });

    expect(report.samples).toHaveLength(3);
    expect(report.note).toBe('2 series: cpu{host=web-1}; cpu{host=web "2"}');
  });

  it("writes a Sentry issue's events as JSON lines, and says when they aren't all there", async () => {
    const { workspace, files } = stubSandbox();

    const errorEvents: ErrorEventSource = {
      listEvents: vi.fn(async () => ({
        complete: false,
        events: [
          {
            id: "event-2",
            timestamp: new Date("2026-11-18T05:22:04.000Z"),
            title: "TypeError: Cannot read properties of undefined",
            release: "checkout@4.2.1",
            tags: { browser: "Chrome" },
          },
          {
            id: "event-1",
            timestamp: new Date("2026-11-18T05:21:04.000Z"),
            title: "TypeError: Cannot read properties of undefined",
            release: "checkout@4.2.1",
            tags: {},
          },
        ],
      })),
    };

    const report = await run(
      investigationTools({ errorEvents }, pullContext(workspace))
        .listSentryEvents,
      {},
    );

    expect(report).toMatchObject({
      file: "evidence/sentry/events.jsonl",
      rows: 2,
    });

    expect(report.note).toContain("only its newest");

    expect(
      jsonLines(file(files, "evidence/sentry/events.jsonl")).map(
        ({ id, timestamp, release }) => ({ id, timestamp, release }),
      ),
    ).toEqual([
      {
        id: "event-1",
        timestamp: "2026-11-18T05:21:04.000Z",
        release: "checkout@4.2.1",
      },
      {
        id: "event-2",
        timestamp: "2026-11-18T05:22:04.000Z",
        release: "checkout@4.2.1",
      },
    ]);
  });

  it("adds each provider's deploys to one file, a week back by default", async () => {
    const { workspace, files } = stubSandbox();

    const sentry = {
      listDeploys: vi.fn(async () => [DEPLOY]),
    } satisfies DeploySource;

    const datadog = {
      listDeploys: vi.fn(async (): Promise<Deploy[]> => [
        {
          version: "checkout@4.2.0",
          deployedAt: new Date("2026-11-18T03:10:00.000Z"),
          source: "datadog",
        },
      ]),
    } satisfies DeploySource;

    const { listDeploys } = investigationTools(
      { deploys: { sentry, datadog } },
      pullContext(workspace),
    );

    await run(listDeploys, { provider: "sentry" });
    await run(listDeploys, { provider: "sentry" });

    const report = await run(listDeploys, {
      provider: "datadog",
      since: "2026-11-18T00:00:00Z",
      query: "source:github deploy",
    });

    expect(sentry.listDeploys).toHaveBeenCalledWith(
      new Date("2026-11-11T06:00:00.000Z"),
      undefined,
    );

    expect(datadog.listDeploys).toHaveBeenCalledWith(
      new Date("2026-11-18T00:00:00Z"),
      "source:github deploy",
    );

    expect(report).toMatchObject({ file: "evidence/deploys.json", rows: 2 });
    expect(report.note).toContain("datadog had 1 deploys");

    expect(JSON.parse(file(files, "evidence/deploys.json"))).toEqual([
      {
        version: "checkout@4.2.0",
        deployedAt: "2026-11-18T03:10:00.000Z",
        source: "datadog",
      },
      {
        version: "checkout@4.2.1",
        deployedAt: "2026-11-18T05:18:00.000Z",
        environment: "production",
        source: "sentry",
      },
    ]);
  });

  it("pulls nothing once the investigation's time is up", async () => {
    const { workspace, files } = stubSandbox();
    const logs = fakeLogs(10);

    const output = await call(
      investigationTools(
        { logs: { splunk: logs } },
        pullContext(workspace, NOW.getTime() - EVIDENCE_BUDGET.ceilingMs),
      ).searchLogs,
      { provider: "splunk", name: "late" },
    );

    expect(output).toMatch(
      /^Time is up\. Call finish now with what you have\./,
    );

    expect(output).toContain("time is up");
    expect(logs.search).not.toHaveBeenCalled();
    expect(files.size).toBe(0);
  });
});
