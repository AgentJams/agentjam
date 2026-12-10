import { useMemoryMongo } from "@agentjam/lib-testing";
import {
  create,
  MemoryRelay,
  TaskRejectedError,
  type Agent,
  type MemoryRelayOptions,
  type OutgoingTask,
  type SourceResponse,
  type TriggerContext,
  type TriggerEvent,
} from "@agentjam/sdk";
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_ADDRESS,
  FIX_DATADOG_ALERTS_SKILL_NAME,
  FIX_GRAFANA_ALERTS_SKILL_NAME,
  SEARCH_SPLUNK_LOGS_SKILL_NAME,
} from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { ALERT_TRIGGERED_TRIGGER_NAME } from "../src/alerts/constants.js";
import {
  AlertInvestigationModel,
  AlertScopeModel,
  AlertWatchModel,
} from "../src/alerts/models.js";
import { AlertServices } from "../src/alerts/services.js";
import { CODER_AGENT_NAME } from "../src/coder/constants.js";
import { database } from "../src/database/models.js";
import { IncidentModel } from "../src/incidents/models.js";
import { WORKSPACE_LAYOUT } from "../src/sandbox/constants.js";
import {
  DATADOG_CUSTOM_VARIABLES_PATH,
  DATADOG_NOTIFICATION_RULES_PATH,
  DATADOG_WEBHOOKS_PATH,
  GRAFANA_CONTACT_POINTS_PATH,
  GRAFANA_POLICIES_PATH,
} from "../src/telemetry/constants.js";
import {
  artifactText,
  createAccount,
  createFakeCoder,
  createMockModel,
  EVIDENCE_QUERY_OUTPUT,
  EVIDENCE_SUMMARY,
  EVIDENCE_ZIP,
  fakeFetch,
  fixture,
  investigatorModel,
  PULL_REQUEST_REPORT,
  sentEvidence,
  stubEvidenceSandbox,
  SUPPORTED_HYPOTHESIS,
  toolCallStep,
  type FixtureRoute,
  type RecordedRequest,
} from "./fakes.js";

vi.mock("../src/connections/constants.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  githubOAuth: {
    provider: "github",
    scopes: ["repo", "project"],
    authorize: async () => undefined,
    token: async () => "gh-test-token",
    release: async () => {},
    watch: () => () => {},
  },
  atlassianOAuth: {
    provider: "atlassian",
    scopes: ["read:jira-work"],
    authorize: async () => undefined,
    token: async () => "atlassian-test-token",
    release: async () => {},
    watch: () => () => {},
  },
  sentryOAuth: {
    provider: "sentry",
    scopes: ["event:read"],
    authorize: async () => undefined,
    token: async () => "sentry-test-token",
    release: async () => {},
    watch: () => () => {},
  },
  pagerDutyOAuth: {
    provider: "pagerduty",
    scopes: ["incidents.read"],
    authorize: async () => undefined,
    token: async () => "pagerduty-test-token",
    release: async () => {},
    watch: () => () => {},
  },
}));

const REPOSITORY = "acme/shop";

const DATADOG_WEBHOOK_URL = "https://factory.example.com/webhooks/datadog";

const GRAFANA_WEBHOOK_URL = "https://factory.example.com/webhooks/grafana";

const WEBHOOK_SECRET = "factory-webhook-secret";

const PUSHED_ALERT_ID = "datadog:1234567:7790000000000000001";

const CHECKOUT_LATENCY_QUERY =
  'histogram_quantile(0.99, sum by (le) (rate(http_request_duration_seconds_bucket{service="checkout"}[5m])))';

const GRAFANA_ALERT_KEY = `grafana:a1b2c3d4e5f60718:${Date.parse("2026-11-18T05:12:30.123456789Z")}:firing`;

const SPLUNK_LOG_LINE = "payment provider timed out after 30000ms";

const NO_EVENTS = { data: [], meta: { page: {} } };

let agents: Agent[];
let network: MemoryRelay;
let requester: Agent;
let factory: Agent;
let coder: ReturnType<typeof createFakeCoder>;

const connectAgents = async (
  options: MemoryRelayOptions = {},
  model = createMockModel(),
) => {
  network = new MemoryRelay(options);
  coder = createFakeCoder(createAccount("github"));

  const factoryHandle = await create({
    name: AGENT_ADDRESS,
    network,
    ...AgentServices.profile(),
  });

  const coderHandle = await create({
    name: CODER_AGENT_NAME,
    network,
    skills: coder.skills,
  });

  requester = await (await create({ name: "alice", network })).connect();

  factory = await factoryHandle.connect(AgentServices.connection(() => model));

  agents = [
    requester,
    factory,
    await coderHandle.connect({ onTask: coder.onTask }),
  ];
};

const receiveWebhooks = () => {
  vi.stubEnv("DATADOG_WEBHOOK_URL", DATADOG_WEBHOOK_URL);
  vi.stubEnv("GRAFANA_WEBHOOK_URL", GRAFANA_WEBHOOK_URL);
  vi.stubEnv("WEBHOOK_SECRET", WEBHOOK_SECRET);
};

const datadogRoutes = (events: unknown = NO_EVENTS): FixtureRoute[] => [
  { method: "GET", path: "/api/v2/events", body: events },
  { method: "POST", path: DATADOG_CUSTOM_VARIABLES_PATH, body: {} },
  { method: "POST", path: DATADOG_WEBHOOKS_PATH, body: {} },
  { method: "GET", path: DATADOG_NOTIFICATION_RULES_PATH, body: { data: [] } },
  {
    method: "POST",
    path: DATADOG_NOTIFICATION_RULES_PATH,
    body: { data: { id: "rule-1" } },
  },
];

const grafanaRoutes = ({
  query = CHECKOUT_LATENCY_QUERY,
  series = [{ metric: {}, values: [[1794978750, "2.4"]] }],
  firing = [],
}: {
  query?: string;
  series?: object[];
  firing?: object[];
} = {}): FixtureRoute[] => [
  {
    method: "GET",
    path: "/api/v1/provisioning/alert-rules/fe1abc2de3",
    body: {
      uid: "fe1abc2de3",
      title: "CheckoutLatencyHigh",
      data: [{ datasourceUid: "prometheus", model: { expr: query } }],
    },
  },
  {
    method: "GET",
    path: "/api/datasources/proxy/uid/prometheus/api/v1/query_range",
    body: { data: { result: series } },
  },
  {
    method: "GET",
    path: "/api/alertmanager/grafana/api/v2/alerts",
    body: firing,
  },
  { method: "GET", path: GRAFANA_CONTACT_POINTS_PATH, body: [] },
  { method: "POST", path: GRAFANA_CONTACT_POINTS_PATH, status: 202, body: {} },
  {
    method: "GET",
    path: GRAFANA_POLICIES_PATH,
    body: fixture("grafana-policies"),
  },
  { method: "PUT", path: GRAFANA_POLICIES_PATH, status: 202, body: {} },
];

const createdBody = (requests: RecordedRequest[], path: string) =>
  JSON.parse(
    requests.find(
      ({ method, url }) => method === "POST" && url.pathname === path,
    )?.body ?? "{}",
  );

const datadogDelivery = (
  requests: RecordedRequest[],
  payload: object = fixture("datadog-webhook") as object,
) => {
  const variable = createdBody(requests, DATADOG_CUSTOM_VARIABLES_PATH);

  const headers: Record<string, string> = JSON.parse(
    createdBody(requests, DATADOG_WEBHOOKS_PATH).custom_headers,
  );

  return new Request(DATADOG_WEBHOOK_URL, {
    method: "POST",
    headers: Object.fromEntries(
      Object.entries(headers).map(([name, value]) => [
        name,
        value === `$${variable.name}` ? variable.value : value,
      ]),
    ),
    body: JSON.stringify(payload),
  });
};

const firingGrafanaAlert = ({
  labels = {},
  ...fields
}: { labels?: Record<string, string>; [field: string]: unknown } = {}) => {
  const [firing] = (
    fixture("grafana-webhook") as {
      alerts: { labels: Record<string, string> }[];
    }
  ).alerts;

  return { ...firing, ...fields, labels: { ...firing!.labels, ...labels } };
};

const findAlertScopes = () =>
  AlertScopeModel.find({}, { scheduleId: 1, scope: 1, _id: 0 }).lean();

const grafanaNotification = (...alerts: object[]) => ({
  ...(fixture("grafana-webhook") as object),
  alerts,
});

const grafanaDelivery = (
  requests: RecordedRequest[],
  payload: object = fixture("grafana-webhook") as object,
) => {
  const { name, settings } = createdBody(requests, GRAFANA_CONTACT_POINTS_PATH);
  const { secret, header, timestampHeader } = settings.hmacConfig;
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({ ...payload, receiver: name });

  return new Request(GRAFANA_WEBHOOK_URL, {
    method: "POST",
    headers: {
      [header]: createHmac("sha256", secret)
        .update(`${timestamp}:${body}`)
        .digest("hex"),
      [timestampHeader]: timestamp,
    },
    body,
  });
};

const pushedIds = async (
  delivery: ReturnType<ReturnType<typeof AlertServices.webhooks>["receive"]>,
) =>
  (await delivery).events.flatMap((pushed) =>
    pushed.type === "event" ? [pushed.event.id] : [],
  );

const scheduleDatadogFixes = (input: Record<string, unknown> = {}) =>
  requester.schedule(AGENT_ADDRESS, "Fix the checkout service's alerts", {
    skill: FIX_DATADOG_ALERTS_SKILL_NAME,
    input: { repository: REPOSITORY, ...input },
    trigger: {
      name: ALERT_TRIGGERED_TRIGGER_NAME,
      config: { scope: "service:checkout" },
    },
  });

const runsStartedBy = async (
  schedule: Awaited<ReturnType<typeof scheduleDatadogFixes>>,
  count: number,
  deliver: () => Promise<SourceResponse>,
) => {
  const runs = schedule.runs()[Symbol.asyncIterator]();
  const started: OutgoingTask[] = [];

  void (async () => {
    while (started.length < count) {
      const next = await runs.next();

      if (next.done) return;

      started.push(next.value);
    }
  })();

  // WARNING: the relay subscribes a schedule to its event keys only once its activation returns, so a delivery
  // sent before then starts no run. It starts one run per event id however often the event arrives.
  await vi.waitFor(
    async () => {
      expect((await deliver()).status).toBe(200);
      expect(started).toHaveLength(count);
    },
    { timeout: 4_000, interval: 100 },
  );

  return Promise.all(started.map((run) => run.result()));
};

const runStartedBy = async (
  schedule: Awaited<ReturnType<typeof scheduleDatadogFixes>>,
  deliver: () => Promise<SourceResponse>,
) => {
  const [artifacts] = await runsStartedBy(schedule, 1, deliver);

  return artifacts!;
};

const subscribed = async (requests: RecordedRequest[], path: string) =>
  vi.waitFor(() =>
    expect(
      requests.some(
        ({ method, url }) => method === "POST" && url.pathname === path,
      ),
    ).toBe(true),
  );

const connectDatadog = (
  datadog: ReturnType<typeof fakeFetch>,
  model = createMockModel(),
) =>
  connectAgents(
    {
      secrets: {
        datadog: {
          baseUrl: "https://api.datadoghq.com",
          config: { site: "datadoghq.com" },
          fetch: (request) => datadog.fetch(request),
        },
      },
    },
    model,
  );

const connectGrafana = (
  grafana: ReturnType<typeof fakeFetch>,
  model = createMockModel(),
) =>
  connectAgents(
    {
      secrets: {
        grafana: {
          baseUrl: "https://acme.grafana.net",
          config: { baseUrl: "https://acme.grafana.net" },
          fetch: (request) => grafana.fetch(request),
        },
      },
    },
    model,
  );

const scheduleGrafanaFixes = async (
  grafana: ReturnType<typeof fakeFetch>,
  input: Record<string, unknown> = {},
) => {
  const schedule = await requester.schedule(
    AGENT_ADDRESS,
    "Fix the checkout alerts",
    {
      skill: FIX_GRAFANA_ALERTS_SKILL_NAME,
      input: { repository: REPOSITORY, ...input },
      trigger: {
        name: ALERT_TRIGGERED_TRIGGER_NAME,
        config: { scope: 'service="checkout"' },
      },
    },
  );

  await vi.waitFor(() =>
    expect(
      grafana.requests.some(
        ({ method, url }) =>
          method === "PUT" && url.pathname === GRAFANA_POLICIES_PATH,
      ),
    ).toBe(true),
  );

  return schedule;
};

const deliverGrafana = (
  grafana: ReturnType<typeof fakeFetch>,
  payload?: object,
) =>
  factory.receiveEvents(
    AlertServices.webhooks("grafana", WEBHOOK_SECRET),
    grafanaDelivery(grafana.requests, payload),
  );

const triggerContext = (
  fired: TriggerEvent[],
  providerFetch: typeof fetch,
  baseUrl = "https://api.datadoghq.com",
  config: Record<string, string> = { site: "datadoghq.com" },
): TriggerContext => ({
  fire: async (event) => {
    fired.push(event);
  },
  credentials: vi.fn().mockResolvedValue("test-token"),
  account: async () => undefined,
  connectionFetch: () => (input, init) =>
    providerFetch(
      typeof input === "string" ? new URL(input, baseUrl) : input,
      init,
    ),
  connectionConfig: async () => config,
});

const grafanaContext = (fired: TriggerEvent[], providerFetch: typeof fetch) =>
  triggerContext(fired, providerFetch, "https://acme.grafana.net", {
    baseUrl: "https://acme.grafana.net",
  });

const alertSchedule = (
  skill: string,
  config: { scope: string } = { scope: "service:checkout" },
) => ({
  id: "schedule-1",
  from: "alice",
  principal: "alice@example.com",
  text: "Fix the checkout service's alerts",
  skill,
  trigger: ALERT_TRIGGERED_TRIGGER_NAME,
  config,
});

const DATADOG_SCHEDULE = alertSchedule(FIX_DATADOG_ALERTS_SKILL_NAME);

const GRAFANA_SCHEDULE = alertSchedule(FIX_GRAFANA_ALERTS_SKILL_NAME, {
  scope: 'service="checkout"',
});

useMemoryMongo(database);

beforeEach(async () => {
  agents = [];

  await Promise.all([
    IncidentModel.deleteMany({}),
    AlertWatchModel.deleteMany({}),
    AlertInvestigationModel.deleteMany({}),
    AlertScopeModel.deleteMany({}),
  ]);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await Promise.all(agents.map((agent) => agent.close()));
});

describe("Fix Datadog Alerts", () => {
  it("routes the scope's alerts to its webhook, and fixes the alert a delivery pushes", async () => {
    receiveWebhooks();

    const datadog = fakeFetch(datadogRoutes());

    await connectDatadog(datadog);

    const schedule = await scheduleDatadogFixes();

    await subscribed(datadog.requests, DATADOG_NOTIFICATION_RULES_PATH);

    expect(createdBody(datadog.requests, DATADOG_WEBHOOKS_PATH)).toMatchObject({
      url: DATADOG_WEBHOOK_URL,
    });

    expect(
      createdBody(datadog.requests, DATADOG_NOTIFICATION_RULES_PATH),
    ).toMatchObject({
      data: { attributes: { filter: { scope: "service:checkout" } } },
    });

    const artifacts = await runStartedBy(schedule, () =>
      factory.receiveEvents(
        AlertServices.webhooks("datadog", WEBHOOK_SECRET),
        datadogDelivery(datadog.requests),
      ),
    );

    expect(artifactText(artifacts, "pull-request.md")).toBe(
      PULL_REQUEST_REPORT,
    );

    expect(coder.investigations()[0]?.text).toContain("High CPU on checkout");

    await expect(
      IncidentModel.findOne({ sourceKeys: PUSHED_ALERT_ID }).lean(),
    ).resolves.toMatchObject({ source: "alert", status: "fixed" });

    await schedule.end();
  });

  it("pulls the Splunk logs the input chose into its evidence sandbox, and hands the coder agent the evidence as files", async () => {
    receiveWebhooks();
    vi.stubEnv("E2B_API_KEY", "e2b-test-key");

    const sandbox = stubEvidenceSandbox();
    const datadog = fakeFetch(datadogRoutes());

    const splunk = fakeFetch([
      {
        method: "POST",
        path: "/services/search/jobs",
        body: fixture("splunk-oneshot"),
      },
    ]);

    await connectAgents(
      {
        secrets: {
          datadog: {
            baseUrl: "https://api.datadoghq.com",
            config: { site: "datadoghq.com" },
            fetch: (request) => datadog.fetch(request),
          },
          splunk: { fetch: (request) => splunk.fetch(request) },
        },
      },
      investigatorModel([
        toolCallStep("searchLogs", {
          provider: "splunk",
          name: "Checkout errors",
          query: "error",
          from: "2026-11-18T05:00:00.000Z",
          to: "2026-11-18T06:00:00.000Z",
        }),
      ]),
    );

    const schedule = await scheduleDatadogFixes({
      logs: { provider: "splunk", index: "main" },
    });

    await subscribed(datadog.requests, DATADOG_NOTIFICATION_RULES_PATH);

    await runStartedBy(schedule, () =>
      factory.receiveEvents(
        AlertServices.webhooks("datadog", WEBHOOK_SECRET),
        datadogDelivery(datadog.requests),
      ),
    );

    expect(splunk.requests).toHaveLength(1);

    expect(
      sandbox.files.get(
        `${WORKSPACE_LAYOUT.project}/evidence/logs/checkout-errors.jsonl`,
      ),
    ).toContain(SPLUNK_LOG_LINE);

    const [investigation] = coder.investigations();

    expect(investigation?.text).toContain(EVIDENCE_SUMMARY);
    expect(investigation?.text).toContain(SUPPORTED_HYPOTHESIS.statement);
    expect(investigation?.text).toContain(EVIDENCE_QUERY_OUTPUT);
    expect(investigation?.text).toContain("evidence.zip is attached");
    expect(investigation?.text).not.toContain(SPLUNK_LOG_LINE);
    await expect(sentEvidence(investigation!)).resolves.toEqual(EVIDENCE_ZIP);

    const [pullRequest] = coder.pullRequests();

    expect(pullRequest?.input).toMatchObject({
      continueFrom: investigation?.id,
      monitorCi: true,
    });

    await expect(sentEvidence(pullRequest!)).resolves.toEqual(EVIDENCE_ZIP);

    await schedule.end();
  });

  it("fixes the alert without evidence files when it has no evidence sandbox", async () => {
    receiveWebhooks();

    const datadog = fakeFetch(datadogRoutes());
    const model = investigatorModel([]);

    await connectDatadog(datadog, model);

    const schedule = await scheduleDatadogFixes();

    await subscribed(datadog.requests, DATADOG_NOTIFICATION_RULES_PATH);

    await runStartedBy(schedule, () =>
      factory.receiveEvents(
        AlertServices.webhooks("datadog", WEBHOOK_SECRET),
        datadogDelivery(datadog.requests),
      ),
    );

    const [investigation] = coder.investigations();

    expect(
      model.doGenerateCalls.filter(({ tools = [] }) => tools.length > 0),
    ).toEqual([]);

    expect(investigation?.attachments).toEqual([]);
    expect(investigation?.text).not.toContain("evidence.zip");
    expect(coder.pullRequests()).toHaveLength(1);

    await schedule.end();
  });

  it.each([
    ["webhook URL", { WEBHOOK_SECRET }],
    ["webhook secret", { DATADOG_WEBHOOK_URL }],
  ])(
    "rejects a schedule while the factory has no Datadog %s",
    async (_missing, env) => {
      for (const [name, value] of Object.entries(env)) {
        vi.stubEnv(name, value);
      }

      await connectAgents();

      await expect(scheduleDatadogFixes()).rejects.toThrow(
        "this factory doesn't receive Datadog webhooks",
      );
    },
  );

  it("rejects a schedule without a scope", async () => {
    receiveWebhooks();

    await connectAgents();

    await expect(
      requester.schedule(AGENT_ADDRESS, "Fix every alert", {
        skill: FIX_DATADOG_ALERTS_SKILL_NAME,
        input: { repository: REPOSITORY },
        trigger: { name: ALERT_TRIGGERED_TRIGGER_NAME, config: {} },
      }),
    ).rejects.toThrow(TaskRejectedError);
  });

  it("rejects a Search Logs task another agent proposes", async () => {
    await connectAgents();

    await expect(
      requester.propose(AGENT_ADDRESS, "Search the logs", {
        skill: SEARCH_SPLUNK_LOGS_SKILL_NAME,
        input: {
          from: "2026-11-18T05:00:00.000Z",
          to: "2026-11-18T06:00:00.000Z",
          limit: 10,
        },
      }),
    ).rejects.toThrow(TaskRejectedError);
  });
});

describe("Fix Grafana Alerts", () => {
  it("routes the scope's alerts to its contact point, and fixes the firing alert a signed notification pushes", async () => {
    receiveWebhooks();

    const grafana = fakeFetch(grafanaRoutes());

    await connectGrafana(grafana);

    const schedule = await scheduleGrafanaFixes(grafana);

    expect(
      createdBody(grafana.requests, GRAFANA_CONTACT_POINTS_PATH).settings,
    ).toMatchObject({ url: GRAFANA_WEBHOOK_URL });

    await runStartedBy(schedule, () => deliverGrafana(grafana));

    expect(coder.investigations()).toHaveLength(1);
    expect(coder.investigations()[0]?.text).toContain("CheckoutLatencyHigh");
    expect(coder.investigations()[0]?.text).toContain(CHECKOUT_LATENCY_QUERY);

    await expect(
      IncidentModel.findOne({ sourceKeys: GRAFANA_ALERT_KEY }).lean(),
    ).resolves.toMatchObject({ source: "alert" });

    await schedule.end();
  });

  it.each([
    [
      "Grafana's alert that a rule's data source returned no data",
      firingGrafanaAlert({
        labels: {
          alertname: "DatasourceNoData",
          rulename: "CheckoutLatencyHigh",
        },
      }),
      {},
      {},
    ],
    [
      "Grafana's alert that a rule's data source failed",
      firingGrafanaAlert({
        labels: {
          alertname: "DatasourceError",
          rulename: "CheckoutLatencyHigh",
        },
      }),
      {},
      {},
    ],
    [
      "a Grafana Cloud Knowledge Graph insight",
      firingGrafanaAlert({
        labels: {
          alertname: "LatencyP95Anomaly",
          grafana_folder: "knowledge-graph",
        },
      }),
      {},
      {},
    ],
    [
      "a rule whose query watches for telemetry that stopped arriving",
      firingGrafanaAlert(),
      {
        query:
          'absent_over_time(nodejs_eventloop_delay_p99_seconds{job="checkout"}[5m])',
      },
      {},
    ],
    [
      "a rule whose query has returned no data since it started firing",
      firingGrafanaAlert(),
      { series: [] },
      {},
    ],
    [
      "an alert below the schedule's minimum severity",
      firingGrafanaAlert({ labels: { severity: "warning" } }),
      {},
      { minSeverity: "critical" },
    ],
  ])(
    "skips %s without asking the model or the coder agent, and files no incident",
    async (_alert, alert, routes, input) => {
      receiveWebhooks();

      const grafana = fakeFetch(grafanaRoutes(routes));
      const model = createMockModel();

      await connectGrafana(grafana, model);

      const schedule = await scheduleGrafanaFixes(grafana, input);

      const artifacts = await runStartedBy(schedule, () =>
        deliverGrafana(grafana, grafanaNotification(alert)),
      );

      expect(artifactText(artifacts, "investigation.md")).toContain(
        "wasn't investigated",
      );

      expect(model.doGenerateCalls).toEqual([]);
      expect(coder.investigations()).toEqual([]);
      await expect(IncidentModel.countDocuments()).resolves.toBe(0);

      await schedule.end();
    },
  );

  it("investigates an alert whose rule sets no severity under any minimum severity", async () => {
    receiveWebhooks();

    const grafana = fakeFetch(grafanaRoutes());
    const { severity: _severity, ...labels } = firingGrafanaAlert().labels;

    await connectGrafana(grafana);

    const schedule = await scheduleGrafanaFixes(grafana, {
      minSeverity: "critical",
    });

    await runStartedBy(schedule, () =>
      deliverGrafana(
        grafana,
        grafanaNotification({ ...firingGrafanaAlert(), labels }),
      ),
    );

    expect(coder.investigations()).toHaveLength(1);

    await schedule.end();
  });

  it("hands the investigation the other alerts firing in the schedule's scope, leaving out Grafana's own", async () => {
    receiveWebhooks();

    const grafana = fakeFetch(
      grafanaRoutes({
        firing: [
          firingGrafanaAlert(),
          firingGrafanaAlert({
            labels: { alertname: "CheckoutErrorsHigh" },
            fingerprint: "0f1e2d3c4b5a6978",
          }),
          firingGrafanaAlert({
            labels: { alertname: "DatasourceNoData" },
            fingerprint: "9e8d7c6b5a4f3e2d",
          }),
        ],
      }),
    );

    await connectGrafana(grafana);

    const schedule = await scheduleGrafanaFixes(grafana);

    await runStartedBy(schedule, () => deliverGrafana(grafana));

    const [investigation] = coder.investigations();

    const [, alsoFiring] =
      investigation?.text.split("Also firing in the schedule's scope:\n") ?? [];

    expect(
      alsoFiring?.split("\n").filter((line) => line.startsWith("- ")),
    ).toEqual([expect.stringContaining("CheckoutErrorsHigh")]);

    const filters = grafana.requests
      .filter(({ url }) => url.pathname.includes("alertmanager"))
      .map(({ url }) => url.searchParams.getAll("filter").join(","));

    expect(new Set(filters)).toEqual(new Set(['service="checkout"']));

    await schedule.end();
  });

  it("counts an alert firing again after its investigation was dismissed on that incident, instead of investigating it again", async () => {
    receiveWebhooks();

    const grafana = fakeFetch(grafanaRoutes());

    await connectGrafana(grafana);

    const schedule = await scheduleGrafanaFixes(grafana);

    await runStartedBy(schedule, () => deliverGrafana(grafana));
    await IncidentModel.updateMany({}, { status: "dismissed" });

    const artifacts = await runStartedBy(schedule, () =>
      deliverGrafana(
        grafana,
        grafanaNotification(
          firingGrafanaAlert({ startsAt: "2026-11-18T07:00:00Z" }),
        ),
      ),
    );

    expect(artifactText(artifacts, "investigation.md")).toContain(
      "already handles",
    );

    expect(coder.investigations()).toHaveLength(1);

    await expect(
      IncidentModel.find({}, { status: 1, occurrences: 1, _id: 0 }).lean(),
    ).resolves.toEqual([{ status: "dismissed", occurrences: 2 }]);

    await schedule.end();
  });

  it("starts one investigation for a storm of alerts, holding the rest back on failed incidents", async () => {
    receiveWebhooks();

    const grafana = fakeFetch(grafanaRoutes());

    await connectGrafana(grafana);

    const schedule = await scheduleGrafanaFixes(grafana);

    const storm = grafanaNotification(
      ...[
        "CheckoutLatencyHigh",
        "CheckoutErrorsHigh",
        "CartRequestRateLow",
      ].map((alertname, index) =>
        firingGrafanaAlert({
          labels: { alertname },
          fingerprint: `a1b2c3d4e5f6071${index}`,
        }),
      ),
    );

    const runs = await runsStartedBy(schedule, 3, () =>
      deliverGrafana(grafana, storm),
    );

    expect(coder.investigations()).toHaveLength(1);

    expect(
      runs.filter((artifacts) =>
        artifactText(artifacts, "investigation.md").includes("held back"),
      ),
    ).toHaveLength(2);

    await expect(
      IncidentModel.countDocuments({
        status: "failed",
        failure: /^Held back/,
      }),
    ).resolves.toBe(2);

    await schedule.end();
  });

  it.each([
    ["investigates an alert once the burst before it is over", 1, 20, 2],
    ["holds back an alert past the day's limit", 8, 120, 1],
  ])("%s", async (_case, earlier, minutesAgo, investigations) => {
    receiveWebhooks();

    const grafana = fakeFetch(grafanaRoutes());

    await connectGrafana(grafana);

    const schedule = await scheduleGrafanaFixes(grafana);

    await runStartedBy(schedule, () => deliverGrafana(grafana));

    const [first] = await AlertInvestigationModel.find().lean();
    const { principal, repository } = first!;
    const startedAt = new Date(Date.now() - minutesAgo * 60 * 1000);

    await AlertInvestigationModel.deleteMany({});

    for (let index = 0; index < earlier; index++) {
      await AlertInvestigationModel.create({
        principal,
        repository,
        startedAt,
      });
    }

    await runStartedBy(schedule, () =>
      deliverGrafana(
        grafana,
        grafanaNotification(
          firingGrafanaAlert({
            labels: { alertname: "CheckoutErrorsHigh" },
            fingerprint: "0f1e2d3c4b5a6978",
          }),
        ),
      ),
    );

    expect(coder.investigations()).toHaveLength(investigations);

    await schedule.end();
  });

  it("rejects a schedule without a scope", async () => {
    receiveWebhooks();

    await connectAgents();

    await expect(
      requester.schedule(AGENT_ADDRESS, "Fix every alert", {
        skill: FIX_GRAFANA_ALERTS_SKILL_NAME,
        input: { repository: REPOSITORY },
        trigger: { name: ALERT_TRIGGERED_TRIGGER_NAME, config: {} },
      }),
    ).rejects.toThrow(TaskRejectedError);
  });

  it("rejects a schedule whose scope isn't label matchers", async () => {
    receiveWebhooks();

    await connectAgents();

    await expect(
      requester.schedule(AGENT_ADDRESS, "Fix the checkout alerts", {
        skill: FIX_GRAFANA_ALERTS_SKILL_NAME,
        input: { repository: REPOSITORY },
        trigger: {
          name: ALERT_TRIGGERED_TRIGGER_NAME,
          config: { scope: "service checkout" },
        },
      }),
    ).rejects.toThrow(TaskRejectedError);
  });
});

describe("The alert_triggered trigger", () => {
  beforeEach(() => {
    receiveWebhooks();
  });

  it("reconciles with the ids the webhook pushes, so a missed delivery starts the same run, firing only alerts that start", async () => {
    const datadog = fakeFetch([
      {
        method: "GET",
        path: "/api/v2/events",
        matches: ({ url }) => url.searchParams.has("page[cursor]"),
        body: fixture("datadog-events-last-page"),
      },
      ...datadogRoutes(fixture("datadog-events")),
    ]);

    const fired: TriggerEvent[] = [];

    const activation =
      await AlertServices.datadogAlertTrigger().onScheduleActive(
        DATADOG_SCHEDULE,
        triggerContext(fired, datadog.fetch),
      );

    await vi.waitFor(() => expect(fired).toHaveLength(2));
    await activation?.stop?.({ reason: "handover" });

    expect(fired.map(({ id }) => id)).toEqual([
      PUSHED_ALERT_ID,
      "datadog:7654321:7790000000000000004",
    ]);

    const delivery = await AlertServices.webhooks(
      "datadog",
      WEBHOOK_SECRET,
    ).receive(datadogDelivery(datadog.requests));

    expect(delivery.events).toEqual([
      expect.objectContaining({
        eventKeys: activation?.eventKeys,
        event: expect.objectContaining({ id: PUSHED_ALERT_ID }),
      }),
    ]);
  });

  it("acknowledges resolved alerts without firing them, and answers 401 for a delivery its schedule's secret didn't sign", async () => {
    const datadog = fakeFetch(datadogRoutes());

    await AlertServices.datadogAlertTrigger().onScheduleActive(
      DATADOG_SCHEDULE,
      triggerContext([], datadog.fetch),
    );

    const recovery = {
      ...(fixture("datadog-webhook") as object),
      eventId: "7790000000000000003",
      transition: "Recovered",
    };

    await expect(
      AlertServices.webhooks("datadog", WEBHOOK_SECRET).receive(
        datadogDelivery(datadog.requests, recovery),
      ),
    ).resolves.toEqual({ response: { status: 200 }, events: [] });

    await expect(
      AlertServices.webhooks("datadog", "another-secret").receive(
        datadogDelivery(datadog.requests),
      ),
    ).resolves.toMatchObject({ response: { status: 401 }, events: [] });
  });

  it("routes a Grafana scope as the contact point's matchers, and pushes only the firing alerts of a notification", async () => {
    const grafana = fakeFetch(grafanaRoutes());

    const activation =
      await AlertServices.grafanaAlertTrigger().onScheduleActive(
        GRAFANA_SCHEDULE,
        grafanaContext([], grafana.fetch),
      );

    const policies = grafana.requests.find(({ method }) => method === "PUT");

    expect(JSON.parse(policies!.body).routes[0]).toMatchObject({
      object_matchers: [["service", "=", "checkout"]],
      continue: true,
    });

    const delivery = AlertServices.webhooks("grafana", WEBHOOK_SECRET).receive(
      grafanaDelivery(grafana.requests),
    );

    await expect(pushedIds(delivery)).resolves.toEqual([
      `grafana:a1b2c3d4e5f60718:${Date.parse("2026-11-18T05:12:30.123456789Z")}:firing`,
    ]);

    expect(activation?.eventKeys).toHaveLength(1);
  });

  it("keeps the webhook and the schedule's scope through a handover and a closing session, and removes both once the schedule ends", async () => {
    const datadog = fakeFetch(datadogRoutes());

    const deletes = () =>
      datadog.requests.filter(({ method }) => method === "DELETE");

    const activate = () =>
      AlertServices.datadogAlertTrigger().onScheduleActive(
        DATADOG_SCHEDULE,
        triggerContext([], datadog.fetch),
      );

    for (const reason of ["handover", "closing"] as const) {
      await (await activate())?.stop?.({ reason });

      await expect(findAlertScopes()).resolves.toEqual([
        { scheduleId: DATADOG_SCHEDULE.id, scope: "service:checkout" },
      ]);
    }

    expect(deletes()).toHaveLength(0);

    await (await activate())?.stop?.({ reason: "ended" });

    const { name } = createdBody(datadog.requests, DATADOG_WEBHOOKS_PATH);

    expect(deletes().map(({ url }) => url.pathname)).toContain(
      `${DATADOG_WEBHOOKS_PATH}/${name}`,
    );

    await expect(AlertScopeModel.countDocuments()).resolves.toBe(0);
  });

  it("removes the Datadog webhook an earlier version subscribed for the schedule, and its watch", async () => {
    const legacyPaths = [
      `${DATADOG_NOTIFICATION_RULES_PATH}/rule-0`,
      `${DATADOG_WEBHOOKS_PATH}/agentjam-factory-0123456789abcdef0123`,
      `${DATADOG_CUSTOM_VARIABLES_PATH}/AGENTJAM_FACTORY_0123456789ABCDEF0123_SECRET`,
    ];

    const datadog = fakeFetch([
      ...datadogRoutes(),
      ...legacyPaths.map((path) => ({ method: "DELETE", path, body: null })),
    ]);

    await AlertWatchModel.create({
      scheduleId: DATADOG_SCHEDULE.id,
      provider: "datadog",
      config: { site: "datadoghq.com" },
      subscription: {
        resources: {
          notificationRule: "rule-0",
          webhook: "agentjam-factory-0123456789abcdef0123",
          secretVariable: "AGENTJAM_FACTORY_0123456789ABCDEF0123_SECRET",
        },
      },
    });

    await AlertServices.datadogAlertTrigger().onScheduleActive(
      DATADOG_SCHEDULE,
      triggerContext([], datadog.fetch),
    );

    expect(
      datadog.requests
        .filter(({ method }) => method === "DELETE")
        .map(({ url }) => url.pathname),
    ).toEqual(legacyPaths);

    await expect(AlertWatchModel.countDocuments()).resolves.toBe(0);
  });

  it("removes the Grafana route and contact point an earlier version subscribed, leaving the rest of the tree", async () => {
    const legacyRoute = {
      receiver: "agentjam-factory-ops",
      object_matchers: [["service", "=", "checkout"]],
      continue: true,
    };

    const grafana = fakeFetch([
      {
        method: "GET",
        path: GRAFANA_POLICIES_PATH,
        body: {
          receiver: "grafana-default-email",
          routes: [legacyRoute, { receiver: "oncall-pagerduty" }],
        },
      },
      {
        method: "DELETE",
        path: `${GRAFANA_CONTACT_POINTS_PATH}/agentjam-factory-ops`,
        status: 202,
        body: {},
      },
      ...grafanaRoutes(),
    ]);

    await AlertWatchModel.create({
      scheduleId: GRAFANA_SCHEDULE.id,
      provider: "grafana",
      config: { url: "https://acme.grafana.net" },
      subscription: {
        resources: {
          contactPoint: "agentjam-factory-ops",
          policy: "agentjam-factory-ops",
        },
      },
    });

    await AlertServices.grafanaAlertTrigger().onScheduleActive(
      GRAFANA_SCHEDULE,
      grafanaContext([], grafana.fetch),
    );

    const [retired] = grafana.requests.filter(({ method }) => method === "PUT");

    expect(JSON.parse(retired!.body)).toEqual({
      receiver: "grafana-default-email",
      routes: [{ receiver: "oncall-pagerduty" }],
    });

    expect(
      grafana.requests.some(
        ({ method, url }) =>
          method === "DELETE" &&
          url.pathname ===
            `${GRAFANA_CONTACT_POINTS_PATH}/agentjam-factory-ops`,
      ),
    ).toBe(true);

    await expect(AlertWatchModel.countDocuments()).resolves.toBe(0);
  });

  it("still watches and forgets the earlier watch when its webhook can't be removed", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    const datadog = fakeFetch([
      ...datadogRoutes(),
      {
        method: "DELETE",
        path: `${DATADOG_WEBHOOKS_PATH}/agentjam-factory-ops`,
        status: 403,
        body: { errors: ["Forbidden"] },
      },
    ]);

    await AlertWatchModel.create({
      scheduleId: DATADOG_SCHEDULE.id,
      provider: "datadog",
      config: { site: "datadoghq.com" },
      subscription: { resources: { webhook: "agentjam-factory-ops" } },
    });

    const activation =
      await AlertServices.datadogAlertTrigger().onScheduleActive(
        DATADOG_SCHEDULE,
        triggerContext([], datadog.fetch),
      );

    expect(activation?.eventKeys).toHaveLength(1);

    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining("Couldn't remove the webhook an earlier version"),
      expect.any(Error),
    );

    await expect(AlertWatchModel.countDocuments()).resolves.toBe(0);

    consoleError.mockRestore();
  });

  it("refuses to watch without the provider's webhook URL", async () => {
    vi.stubEnv("GRAFANA_WEBHOOK_URL", "");

    await expect(
      AlertServices.grafanaAlertTrigger().onScheduleActive(
        GRAFANA_SCHEDULE,
        grafanaContext([], fakeFetch(grafanaRoutes()).fetch),
      ),
    ).rejects.toThrow("GRAFANA_WEBHOOK_URL and WEBHOOK_SECRET must be set");
  });
});
