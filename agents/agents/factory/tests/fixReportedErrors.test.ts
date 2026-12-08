import { DEFAULT_MODEL } from "@agentjam/lib-models";
import { useMemoryMongo } from "@agentjam/lib-testing";
import {
  create,
  MemoryRelay,
  type ActionRequest,
  type Agent,
  type AgentHandlers,
  type ConnectionEvent,
  type ConnectionGrant,
  type CredentialSource,
  type TriggerContext,
  type TriggerEvent,
  type TriggerSchedule,
} from "@agentjam/sdk";
import { pagerdutyWebhooks } from "@agentjam/sdk/pagerduty";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_ADDRESS,
  FIX_PAGERDUTY_INCIDENTS_SKILL_NAME,
  FIX_SENTRY_ERRORS_SKILL_NAME,
} from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { CasefileModel } from "../src/casefiles/models.js";
import { CasefileServices } from "../src/casefiles/services.js";
import {
  CODER_AGENT_NAME,
  MONITOR_REVIEWS_SKILL_NAME,
  REVIEW_FEEDBACK_TRIGGER_NAME,
} from "../src/coder/constants.js";
import { database } from "../src/database/models.js";
import { ERROR_REPORTED_TRIGGER_NAME } from "../src/errors/constants.js";
import { IncidentModel } from "../src/incidents/models.js";
import { PagerDutyCommands } from "../src/pagerduty/commands.js";
import { PagerDutyWatchModel } from "../src/pagerduty/models.js";
import { PagerDutyServices } from "../src/pagerduty/services.js";
import type { PagerDutyTriggerConfig } from "../src/pagerduty/types.js";
import { WORKSPACE_LAYOUT } from "../src/sandbox/constants.js";
import { SentryServices } from "../src/sentry/services.js";
import type { SentryIssue } from "../src/sentry/types.js";
import { WatermarkModel } from "../src/watermarks/models.js";
import {
  artifactText,
  createAccount,
  createFakeCoder,
  createMockModel,
  EVIDENCE_QUERY_OUTPUT,
  EVIDENCE_SUMMARY,
  EVIDENCE_ZIP,
  INVESTIGATION_MARKDOWN,
  investigatorModel,
  PULL_REQUEST_REPORT,
  REAL_BUG,
  sentEvidence,
  stubEvidenceSandbox,
  stubFetch,
  SUPPORTED_HYPOTHESIS,
  toolCallStep,
  type StubbedRequest,
  type StubbedResponse,
  type SubscriptionRequest,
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

const SENTRY_ISSUES_PATH = "/api/0/projects/acme/shop/issues/";

const SENTRY_ISSUE_PATH = "/api/0/organizations/acme/issues/4501/";

const SENTRY_PERMALINK = "https://acme.sentry.io/issues/4501/";

const SERVICE_ID = "PSHOP01";

const WEBHOOK_URL = "https://factory.example.com/webhooks/pagerduty";

const SUBSCRIPTION_ID = "PSUB001";

const WEBHOOK_SECRET = "factory-webhook-secret";

const ALERT_STACK =
  "TypeError: Cannot read properties of undefined (reading 'total')\n    at applyCoupon (src/checkout/coupon.ts:42:18)";

let agents: Agent[];
let requester: Agent;
let factory: Agent;
let coder: ReturnType<typeof createFakeCoder>;

const connectAgents = async (
  model = createMockModel(),
  coderGitHub: CredentialSource = createAccount("github"),
  requesterHandlers: AgentHandlers = {},
) => {
  const network = new MemoryRelay();

  coder = createFakeCoder(coderGitHub);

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

  requester = await (
    await create({ name: "alice", network })
  ).connect(requesterHandlers);

  factory = await factoryHandle.connect(AgentServices.connection(() => model));

  agents = [
    requester,
    factory,
    await coderHandle.connect({ onTask: coder.onTask }),
  ];
};

const CODER_INSTALL_URL =
  "https://github.com/apps/agentjam-coder/installations/new?state=s";

const grantKeyOf = ({ requester: holder, principal }: ConnectionGrant) =>
  JSON.stringify([holder, principal]);

const createGrantedAccount = () => {
  const account = createAccount("github");
  const granted = new Set<string>();
  const listeners: ((event: ConnectionEvent) => void)[] = [];

  // INVARIANT: like the network's, these grants are keyed by requester and principal, never by skill.
  vi.mocked(account.authorize).mockImplementation(async (grant) =>
    granted.has(grantKeyOf(grant)) ? undefined : CODER_INSTALL_URL,
  );

  account.watch = (listener) => {
    listeners.push(listener);

    return () => {};
  };

  const connectAccount = (grant: ConnectionGrant) => {
    granted.add(grantKeyOf(grant));

    for (const listener of listeners) {
      listener({ type: "ready", provider: "github", grant });
    }
  };

  return { account, connectAccount };
};

const minutesFromNow = (minutes: number) =>
  new Date(Date.now() + minutes * 60_000).toISOString();

const sentryIssue = (id: string, firstSeen: string): SentryIssue => ({
  id,
  shortId: `SHOP-${id}`,
  title: "TypeError: Cannot read properties of undefined (reading 'total')",
  culprit: "applyCoupon(src/checkout/coupon)",
  permalink: `https://acme.sentry.io/issues/${id}/`,
  level: "error",
  firstSeen,
  count: "17",
});

const SENTRY_EVENT = {
  eventID: "e1",
  entries: [
    {
      type: "exception",
      data: {
        values: [
          {
            type: "RangeError",
            value: "Invalid coupon amount",
            stacktrace: {
              frames: [
                { filename: "src/checkout/parse.ts", lineNo: 9, inApp: true },
              ],
            },
          },
          {
            type: "TypeError",
            value: "Cannot read properties of undefined (reading 'total')",
            stacktrace: {
              frames: [
                {
                  filename: "node_modules/express/lib/router.js",
                  function: "handle",
                  lineNo: 284,
                  inApp: false,
                },
                {
                  filename: "src/checkout/coupon.ts",
                  function: "applyCoupon",
                  lineNo: 42,
                  colNo: 18,
                  inApp: true,
                },
              ],
            },
          },
        ],
      },
    },
  ],
};

const stubSentry = (
  issues: SentryIssue[],
  overrides: Record<string, StubbedResponse> = {},
) =>
  stubFetch({
    [`GET ${SENTRY_ISSUES_PATH}`]: issues,
    [`GET ${SENTRY_ISSUE_PATH}`]: sentryIssue("4501", minutesFromNow(1)),
    [`GET ${SENTRY_ISSUE_PATH}events/latest/`]: SENTRY_EVENT,
    ...overrides,
  });

const pagerDutyIncident = {
  id: "Q1INC",
  incident_number: 1234,
  title: "Checkout returns 500s",
  html_url: "https://acme.pagerduty.com/incidents/Q1INC",
  status: "triggered",
  urgency: "high",
  created_at: minutesFromNow(0),
  service: { id: SERVICE_ID, summary: "Shop checkout" },
};

/**
 * Stubs PagerDuty's API, which keeps the webhook subscriptions created through it.
 *
 * @param overrides Responses that replace or add to the stubbed ones, keyed by method and path.
 * @return Every request made, in order, which grows as requests arrive.
 */
const stubPagerDuty = (overrides: Record<string, StubbedResponse> = {}) => {
  const subscriptions: { id: string; description: string }[] = [];

  return stubFetch({
    "POST /webhook_subscriptions": ({
      webhook_subscription,
    }: SubscriptionRequest) => {
      const { description } = webhook_subscription;

      subscriptions.push({
        id: `${SUBSCRIPTION_ID}-${subscriptions.length}`,
        description,
      });

      return { webhook_subscription: subscriptions.at(-1) };
    },
    "GET /webhook_subscriptions": () => ({
      webhook_subscriptions: subscriptions,
      more: false,
    }),
    "GET /incidents/Q1INC": { incident: pagerDutyIncident },
    "GET /incidents/Q1INC/alerts": {
      alerts: [
        {
          id: "A1",
          summary: "Checkout 5xx rate above 5%",
          body: { details: { stack: ALERT_STACK } },
        },
      ],
    },
    ...overrides,
  });
};

const subscriptionHeaders = (requested: StubbedRequest[]) => {
  const created = requested.find(({ method }) => method === "POST");

  const { delivery_method } = (created!.body as SubscriptionRequest)
    .webhook_subscription;

  return Object.fromEntries(
    delivery_method.custom_headers.map(({ name, value }) => [name, value]),
  );
};

const subscriptionChanges = (requested: StubbedRequest[]) =>
  requested
    .filter(({ method }) => method !== "GET")
    .map(({ method, url }) => `${method} ${url.pathname}`);

const webhookBody = (eventType = "incident.triggered") =>
  JSON.stringify({
    event: {
      id: "01EVENT",
      event_type: eventType,
      resource_type: "incident",
      occurred_at: minutesFromNow(0),
      data: {
        id: "Q1INC",
        type: "incident",
        number: 1234,
        title: "Checkout returns 500s",
        service: { id: SERVICE_ID, type: "service_reference" },
      },
    },
  });

const scheduleSentryFixes = (
  input: Record<string, unknown> = { repository: REPOSITORY },
  config: Record<string, unknown> = { organization: "acme", project: "shop" },
) =>
  requester.schedule(AGENT_ADDRESS, "Fix new errors of the shop project", {
    skill: FIX_SENTRY_ERRORS_SKILL_NAME,
    input,
    trigger: { name: ERROR_REPORTED_TRIGGER_NAME, config },
  });

const schedulePagerDutyFixes = () =>
  requester.schedule(AGENT_ADDRESS, "Fix incidents of the checkout service", {
    skill: FIX_PAGERDUTY_INCIDENTS_SKILL_NAME,
    input: { repository: REPOSITORY },
    trigger: {
      name: ERROR_REPORTED_TRIGGER_NAME,
      config: { serviceId: SERVICE_ID },
    },
  });

const firstRunArtifacts = async (
  schedule: Awaited<ReturnType<typeof scheduleSentryFixes>>,
) => {
  const { value: run } = await schedule.runs()[Symbol.asyncIterator]().next();

  return run.result();
};

const PAGERDUTY_SCHEDULE: TriggerSchedule<PagerDutyTriggerConfig> = {
  id: "schedule-3",
  from: "alice",
  principal: "alice@example.com",
  text: "Fix incidents of the checkout service",
  skill: FIX_PAGERDUTY_INCIDENTS_SKILL_NAME,
  trigger: ERROR_REPORTED_TRIGGER_NAME,
  config: { serviceId: SERVICE_ID },
};

const triggerContext = (fired: TriggerEvent[]): TriggerContext => ({
  fire: async (event) => {
    fired.push(event);
  },
  credentials: vi.fn().mockResolvedValue("test-token"),
  account: async () => undefined,
  connectionFetch: () => fetch,
  connectionConfig: async () => ({}),
});

useMemoryMongo(database);

beforeEach(async () => {
  agents = [];

  await Promise.all([
    IncidentModel.deleteMany({}),
    CasefileModel.deleteMany({}),
    WatermarkModel.deleteMany({}),
    PagerDutyWatchModel.deleteMany({}),
  ]);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(agents.map((agent) => agent.close()));
});

describe("Fix Sentry Errors", () => {
  it("investigates a new Sentry issue from its stack trace and opens a pull request fixing it", async () => {
    await connectAgents();

    stubSentry([sentryIssue("4501", minutesFromNow(1))]);

    const schedule = await scheduleSentryFixes();
    const artifacts = await firstRunArtifacts(schedule);

    expect(artifactText(artifacts, "investigation.md")).toBe(
      INVESTIGATION_MARKDOWN,
    );

    expect(artifactText(artifacts, "pull-request.md")).toBe(
      PULL_REQUEST_REPORT,
    );

    const [investigation] = coder.investigations();

    expect(investigation?.input).toEqual({
      repository: REPOSITORY,
      model: DEFAULT_MODEL,
    });

    expect(investigation?.text).toContain(SENTRY_PERMALINK);

    expect(investigation?.text).toContain(
      "TypeError: Cannot read properties of undefined (reading 'total')\n" +
        "  at applyCoupon (src/checkout/coupon.ts:42:18)\n" +
        "  at handle (node_modules/express/lib/router.js:284) [library]\n\n" +
        "Caused by:\nRangeError: Invalid coupon amount",
    );

    const [pullRequest] = coder.pullRequests();

    expect(pullRequest?.input).toEqual({
      repository: REPOSITORY,
      model: DEFAULT_MODEL,
      draft: false,
      continueFrom: investigation?.id,
      monitorCi: true,
    });

    expect(pullRequest?.text).toContain(REAL_BUG.rootCause);

    expect(coder.reviewMonitors()).toEqual([
      expect.objectContaining({
        skill: MONITOR_REVIEWS_SKILL_NAME,
        trigger: REVIEW_FEEDBACK_TRIGGER_NAME,
        config: {
          repository: REPOSITORY,
          pullRequest: 8,
          model: DEFAULT_MODEL,
          monitorCi: true,
        },
      }),
    ]);

    await expect(
      IncidentModel.findOne({ sourceKeys: "sentry:acme/4501" }).lean(),
    ).resolves.toMatchObject({
      source: "error",
      status: "fixed",
      pullRequestUrl: "https://github.com/acme/shop/pull/8",
      fingerprint: expect.stringMatching(/^[0-9a-f]{16}$/),
    });

    await schedule.end();
  });

  it("runs a schedule's coder tasks under the GitHub grant connected when it was made, asking for no consent again", async () => {
    const coderGitHub = createGrantedAccount();
    const requests: ActionRequest[] = [];

    await connectAgents(createMockModel(), coderGitHub.account, {
      onActionRequired: (request) => {
        requests.push(request);
      },
    });

    stubSentry([sentryIssue("4501", minutesFromNow(1))]);

    const scheduled = scheduleSentryFixes();

    await vi.waitFor(() => expect(requests).not.toHaveLength(0));

    const authorized = vi.mocked(coderGitHub.account.authorize).mock;
    const prepared = authorized.calls.map(([grant]) => grant);

    for (const grant of prepared) coderGitHub.connectAccount(grant);

    const schedule = await scheduled;
    const artifacts = await firstRunArtifacts(schedule);
    const [pullRequest] = coder.pullRequests();

    expect(artifactText(artifacts, "pull-request.md")).toBe(
      PULL_REQUEST_REPORT,
    );

    expect(requests).toHaveLength(1);

    expect(authorized.calls.at(-1)?.[0]).toEqual({
      requester: AGENT_ADDRESS,
      id: pullRequest?.id,
      principal: prepared[0]?.principal,
    });

    await expect(authorized.results.at(-1)?.value).resolves.toBeUndefined();

    await schedule.end();
  });

  it("pulls the issue's events and its project's releases into the evidence sandbox, and attaches evidence.zip to both coder tasks", async () => {
    vi.stubEnv("E2B_API_KEY", "e2b-test-key");

    const sandbox = stubEvidenceSandbox();

    await connectAgents(
      investigatorModel([
        toolCallStep("listSentryEvents", {}),
        toolCallStep("listDeploys", { provider: "sentry" }),
      ]),
    );

    const requested = stubSentry([sentryIssue("4501", minutesFromNow(1))], {
      [`GET ${SENTRY_ISSUE_PATH}`]: {
        ...sentryIssue("4501", minutesFromNow(1)),
        project: { id: "77", slug: "shop" },
      },
      [`GET ${SENTRY_ISSUE_PATH}events/`]: [
        {
          eventID: "e1",
          dateCreated: "2026-11-18T05:21:04.000Z",
          title: "TypeError: Cannot read properties of undefined",
          tags: [{ key: "release", value: "checkout@4.2.1" }],
        },
      ],
      "GET /api/0/organizations/acme/releases/": [
        {
          version: "checkout@4.2.1",
          dateCreated: minutesFromNow(-30),
          lastDeploy: {
            environment: "production",
            dateFinished: minutesFromNow(-20),
          },
        },
      ],
    });

    const schedule = await scheduleSentryFixes();

    await firstRunArtifacts(schedule);

    expect(
      requested
        .filter(({ url }) => url.pathname.endsWith("/releases/"))
        .map(({ url }) => url.searchParams.get("project")),
    ).toEqual(["77"]);

    expect(
      sandbox.files.get(
        `${WORKSPACE_LAYOUT.project}/evidence/sentry/events.jsonl`,
      ),
    ).toContain('"release":"checkout@4.2.1"');

    expect(
      sandbox.files.get(`${WORKSPACE_LAYOUT.project}/evidence/deploys.json`),
    ).toContain('"version": "checkout@4.2.1"');

    const [investigation] = coder.investigations();
    const [pullRequest] = coder.pullRequests();

    expect(investigation?.text).toContain(EVIDENCE_SUMMARY);
    expect(investigation?.text).toContain(SUPPORTED_HYPOTHESIS.statement);
    expect(investigation?.text).toContain(EVIDENCE_QUERY_OUTPUT);
    await expect(sentEvidence(investigation!)).resolves.toEqual(EVIDENCE_ZIP);
    await expect(sentEvidence(pullRequest!)).resolves.toEqual(EVIDENCE_ZIP);

    const incident = await IncidentModel.findOne({}).orFail().lean();

    await expect(CasefileServices.load(incident)).resolves.toMatchObject({
      summary: EVIDENCE_SUMMARY,
      rootCause: { output: EVIDENCE_QUERY_OUTPUT },
      reviewed: true,
      archive: EVIDENCE_ZIP,
    });

    await schedule.end();
  });

  it("only investigates when the input turns pull requests off", async () => {
    await connectAgents();

    stubSentry([sentryIssue("4501", minutesFromNow(1))]);

    const schedule = await scheduleSentryFixes({
      repository: REPOSITORY,
      openPullRequest: false,
    });

    expect(
      artifactText(await firstRunArtifacts(schedule), "pull-request.md"),
    ).toBe(
      "No pull request was opened, since the schedule's input turned pull requests off.",
    );

    expect(coder.investigations()).toHaveLength(1);
    expect(coder.pullRequests()).toHaveLength(0);

    await schedule.end();
  });

  it("opens no pull request when the coder finds no bug in the repository", async () => {
    await connectAgents();

    coder.options.investigation = {
      ...REAL_BUG,
      realBug: false,
      rootCause: "The payment provider was down.",
    };

    stubSentry([sentryIssue("4501", minutesFromNow(1))]);

    const schedule = await scheduleSentryFixes();

    expect(
      artifactText(await firstRunArtifacts(schedule), "pull-request.md"),
    ).toBe(
      `No pull request was opened, since ${CODER_AGENT_NAME} found no bug in ${REPOSITORY}: ` +
        "The payment provider was down.",
    );

    expect(coder.pullRequests()).toHaveLength(0);

    await expect(
      IncidentModel.findOne({ sourceKeys: "sentry:acme/4501" }).lean(),
    ).resolves.toMatchObject({ status: "dismissed" });

    await schedule.end();
  });

  it("runs a schedule's fixes on the model its input chose, from the investigation to the review monitor", async () => {
    await connectAgents();

    stubSentry([sentryIssue("4501", minutesFromNow(1))]);

    const schedule = await scheduleSentryFixes({
      repository: REPOSITORY,
      model: "gpt-6.2-sol",
    });

    await firstRunArtifacts(schedule);

    const [investigation] = coder.investigations();

    expect(investigation?.input).toMatchObject({ model: "gpt-6.2-sol" });

    expect(coder.pullRequests()[0]?.input).toMatchObject({
      model: "gpt-6.2-sol",
      continueFrom: investigation?.id,
      monitorCi: true,
    });

    expect(coder.reviewMonitors()[0]?.config).toMatchObject({
      model: "gpt-6.2-sol",
      monitorCi: true,
    });

    await schedule.end();
  });

  it("rejects a schedule on a model whose provider has no API key", async () => {
    await connectAgents();

    await expect(
      scheduleSentryFixes({ repository: REPOSITORY, model: "claude-opus-5-5" }),
    ).rejects.toThrow(
      "claude-opus-5-5 isn't available right now. Choose another model",
    );
  });
});

describe("The Sentry error_reported trigger", () => {
  it("fires the issues first seen since its watermark, oldest first", async () => {
    await WatermarkModel.create({
      _id: "alice/schedule-1",
      watermark: {
        since: new Date(Date.now() - 3_600_000).toISOString(),
        checkedAt: new Date(Date.now() - 600_000).toISOString(),
      },
      updatedAt: new Date(),
    });

    const requested = stubSentry([
      sentryIssue("4503", minutesFromNow(-1)),
      sentryIssue("4502", minutesFromNow(-5)),
      sentryIssue("4400", minutesFromNow(-120)),
    ]);

    const fired: TriggerEvent[] = [];

    const activation = await SentryServices.newErrorTrigger().onScheduleActive(
      {
        id: "schedule-1",
        from: "alice",
        principal: "alice@example.com",
        text: "Fix new errors of the shop project",
        skill: FIX_SENTRY_ERRORS_SKILL_NAME,
        trigger: ERROR_REPORTED_TRIGGER_NAME,
        config: { region: "de", organization: "acme", project: "shop" },
      },
      triggerContext(fired),
    );

    await vi.waitFor(() => expect(fired).toHaveLength(2));
    await activation?.stop?.({ reason: "handover" });

    expect(fired.map(({ id }) => id)).toEqual([
      "sentry:de:acme:4502",
      "sentry:de:acme:4503",
    ]);

    expect(fired[0]?.data).toMatchObject({
      region: "de",
      organization: "acme",
      project: "shop",
      issueId: "4502",
      shortId: "SHOP-4502",
    });

    const [list] = requested;

    expect(list?.url.host).toBe("de.sentry.io");

    expect(list?.url.searchParams.get("query")).toMatch(
      /^is:unresolved firstSeen:>\d{4}-\d{2}-\d{2}T/,
    );
  });
});

describe("Fix PagerDuty Incidents", () => {
  it("subscribes a webhook to the service, and fixes the incident it pushes", async () => {
    vi.stubEnv("PAGERDUTY_WEBHOOK_URL", WEBHOOK_URL);
    vi.stubEnv("WEBHOOK_SECRET", WEBHOOK_SECRET);
    await connectAgents();

    const requested = stubPagerDuty();
    const schedule = await schedulePagerDutyFixes();

    await vi.waitFor(() =>
      expect(requested.some(({ method }) => method === "POST")).toBe(true),
    );

    expect(
      requested.find(({ method }) => method === "POST")?.body,
    ).toMatchObject({
      webhook_subscription: {
        delivery_method: { type: "http_delivery_method", url: WEBHOOK_URL },
        events: ["incident.triggered"],
        filter: { type: "service_reference", id: SERVICE_ID },
      },
    });

    const firstRun = firstRunArtifacts(schedule);

    const response = await factory.receiveEvents(
      pagerdutyWebhooks({ secret: WEBHOOK_SECRET }),
      { headers: subscriptionHeaders(requested), body: webhookBody() },
    );

    expect(response.status).toBe(200);

    const artifacts = await firstRun;

    expect(artifactText(artifacts, "pull-request.md")).toBe(
      PULL_REQUEST_REPORT,
    );

    expect(coder.investigations()[0]?.text).toContain(
      "applyCoupon (src/checkout/coupon.ts:42:18)",
    );

    await expect(
      IncidentModel.findOne({ sourceKeys: "pagerduty:Q1INC" }).lean(),
    ).resolves.toMatchObject({ source: "error", status: "fixed" });

    await schedule.end();
  });

  it.each([
    ["webhook URL", { WEBHOOK_SECRET }],
    ["webhook secret", { PAGERDUTY_WEBHOOK_URL: WEBHOOK_URL }],
  ])(
    "rejects a schedule while the factory has no PagerDuty %s",
    async (_missing, env) => {
      for (const [name, value] of Object.entries(env)) {
        vi.stubEnv(name, value);
      }

      await connectAgents();

      await expect(schedulePagerDutyFixes()).rejects.toThrow(
        "this factory doesn't receive PagerDuty webhooks",
      );
    },
  );
});

describe("The PagerDuty error_reported trigger", () => {
  beforeEach(() => {
    vi.stubEnv("PAGERDUTY_WEBHOOK_URL", WEBHOOK_URL);
    vi.stubEnv("WEBHOOK_SECRET", WEBHOOK_SECRET);
  });

  it("keeps the schedule's subscription when another session takes the schedule over", async () => {
    const requested = stubPagerDuty();

    const activation = await PagerDutyServices.watchIncidents(
      PAGERDUTY_SCHEDULE,
      triggerContext([]),
    );

    await activation?.stop?.({ reason: "handover" });

    expect(subscriptionChanges(requested)).toEqual([
      "POST /webhook_subscriptions",
    ]);
  });

  it("deletes the schedule's subscription once the schedule ends", async () => {
    const requested = stubPagerDuty();

    const activation = await PagerDutyServices.watchIncidents(
      PAGERDUTY_SCHEDULE,
      triggerContext([]),
    );

    await activation?.stop?.({ reason: "ended" });

    expect(subscriptionChanges(requested)).toEqual([
      "POST /webhook_subscriptions",
      `DELETE /webhook_subscriptions/${SUBSCRIPTION_ID}-0`,
    ]);
  });

  it("dispatches the service's incidents under the schedule's own key", async () => {
    const requested = stubPagerDuty();

    const activation = await PagerDutyServices.watchIncidents(
      PAGERDUTY_SCHEDULE,
      triggerContext([]),
    );

    const delivery = await pagerdutyWebhooks({
      secret: WEBHOOK_SECRET,
    }).receive({
      headers: subscriptionHeaders(requested),
      body: webhookBody(),
    });

    expect(delivery.events).toEqual([
      expect.objectContaining({
        eventKeys: activation?.eventKeys,
        event: expect.objectContaining({
          id: "pagerduty:01EVENT",
          data: expect.objectContaining({
            eventType: "incident.triggered",
            incident: expect.objectContaining({ id: "Q1INC" }),
          }),
        }),
      }),
    ]);
  });

  it("answers 401 with no events for a webhook without its schedule's secret", async () => {
    const requested = stubPagerDuty();

    await PagerDutyServices.watchIncidents(
      PAGERDUTY_SCHEDULE,
      triggerContext([]),
    );

    await expect(
      pagerdutyWebhooks({ secret: "another-secret" }).receive({
        headers: subscriptionHeaders(requested),
        body: webhookBody(),
      }),
    ).resolves.toMatchObject({ response: { status: 401 }, events: [] });
  });

  it("deletes the subscription and watch an earlier factory kept for the schedule", async () => {
    const requested = stubPagerDuty({
      [`DELETE /webhook_subscriptions/${SUBSCRIPTION_ID}`]: null,
    });

    await PagerDutyWatchModel.create({
      scheduleId: PAGERDUTY_SCHEDULE.id,
      subscriptionId: SUBSCRIPTION_ID,
    });

    await PagerDutyServices.watchIncidents(
      PAGERDUTY_SCHEDULE,
      triggerContext([]),
    );

    expect(
      requested.find(({ method }) => method === "DELETE")?.url.pathname,
    ).toBe(`/webhook_subscriptions/${SUBSCRIPTION_ID}`);

    await expect(PagerDutyWatchModel.countDocuments()).resolves.toBe(0);
  });

  it("still removes the earlier watch when its subscription can't be deleted", async () => {
    stubPagerDuty();

    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    const deleteSubscription = vi
      .spyOn(PagerDutyCommands, "deleteWebhookSubscription")
      .mockRejectedValue(new Error("PagerDuty answered 403"));

    await PagerDutyWatchModel.create({
      scheduleId: PAGERDUTY_SCHEDULE.id,
      subscriptionId: SUBSCRIPTION_ID,
    });

    await PagerDutyServices.watchIncidents(
      PAGERDUTY_SCHEDULE,
      triggerContext([]),
    );

    expect(deleteSubscription).toHaveBeenCalledWith(
      "test-token",
      SUBSCRIPTION_ID,
    );

    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining(
        `Couldn't delete PagerDuty webhook subscription ${SUBSCRIPTION_ID}`,
      ),
      expect.any(Error),
    );

    await expect(PagerDutyWatchModel.countDocuments()).resolves.toBe(0);

    deleteSubscription.mockRestore();
    consoleError.mockRestore();
  });

  it("doesn't watch without a webhook URL or secret", async () => {
    vi.stubEnv("WEBHOOK_SECRET", "");

    await expect(
      PagerDutyServices.watchIncidents(PAGERDUTY_SCHEDULE, triggerContext([])),
    ).rejects.toThrow("PAGERDUTY_WEBHOOK_URL and WEBHOOK_SECRET must be set");
  });
});
