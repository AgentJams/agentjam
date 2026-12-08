import { useMemoryMongo } from "@agentjam/lib-testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_ADDRESS,
  WATCH_DATADOG_DEPLOYS_SKILL_NAME,
  WATCH_DEPLOYS_SKILL_NAME,
  WATCH_SENTRY_DEPLOYS_SKILL_NAME,
} from "../src/agent/constants.js";
import { database } from "../src/database/models.js";
import { MAX_JUDGED_DEPLOYS } from "../src/deploys/constants.js";
import { ISSUE_ASSIGNED_TRIGGER_NAME } from "../src/github/constants.js";
import { IncidentModel } from "../src/incidents/models.js";
import { LogServices } from "../src/logs/services.js";
import type { LogSearch } from "../src/logs/types.js";
import {
  artifactText,
  createMockModel,
  fakeFetch,
  PULL_REQUEST_REPORT,
  stubFetch,
} from "./fakes.js";
import { connectFactoryNetwork, type FactoryNetwork } from "./network.js";

const { stubOAuth } = vi.hoisted(() => ({
  stubOAuth: (provider: string) => ({
    provider,
    scopes: ["test"],
    authorize: async () => undefined,
    token: async () => `${provider}-test-token`,
    release: async () => {},
    watch: () => () => {},
  }),
}));

vi.mock("../src/connections/constants.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  githubOAuth: stubOAuth("github"),
  atlassianOAuth: stubOAuth("atlassian"),
  sentryOAuth: stubOAuth("sentry"),
  pagerDutyOAuth: stubOAuth("pagerduty"),
}));

const REPOSITORY = "acme/shop";

const MINUTE_MS = 60_000;

const ago = (minutes: number) => new Date(Date.now() - minutes * MINUTE_MS);

const LOGS = { provider: "splunk", index: "main" };

let network: FactoryNetwork;

const watch = async (
  skill: string,
  input: Record<string, unknown> = {},
  secrets: Parameters<typeof connectFactoryNetwork>[1] = { splunk: {} },
) => {
  network ??= await connectFactoryNetwork(createMockModel(), secrets);

  const task = await network.requester.propose(AGENT_ADDRESS, "Watch", {
    skill,
    input: { repository: REPOSITORY, ...input },
  });

  return task.result();
};

const watchGitHub = async (input: Record<string, unknown> = {}) =>
  artifactText(
    await watch(WATCH_DEPLOYS_SKILL_NAME, { logs: LOGS, ...input }),
    "deploys.md",
  );

interface Deployment {
  id: number;
  ref: string;
  at: Date;
  state?: string;
  /** The statuses GitHub lists besides the one at `at`, in the order it lists them. */
  later?: { state: string; at: Date }[];
}

const stubGitHub = (
  deployments: Deployment[],
  releases: { tag: string; at: Date }[] = [],
) =>
  stubFetch({
    "GET /repos/acme/shop/deployments": deployments.map(({ id, ref, at }) => ({
      id,
      ref,
      sha: "0123456789abcdef",
      environment: "production",
      created_at: new Date(at.getTime() - MINUTE_MS).toISOString(),
    })),
    ...Object.fromEntries(
      deployments.map(({ id, at, state = "success", later = [] }) => [
        `GET /repos/acme/shop/deployments/${id}/statuses`,
        [...later, { state, at }].map((status) => ({
          state: status.state,
          created_at: status.at.toISOString(),
        })),
      ]),
    ),
    "GET /repos/acme/shop/releases": releases.map(({ tag, at }) => ({
      tag_name: tag,
      html_url: `https://github.com/acme/shop/releases/tag/${tag}`,
      draft: false,
      published_at: at.toISOString(),
    })),
  });

const stubLogs = (errorsIn: (range: { from: Date; to: Date }) => number) => {
  const search = vi.fn(async ({ from, to }: LogSearch) =>
    Array.from({ length: errorsIn({ from, to }) }, (_, index) => ({
      id: `${from.getTime()}-${index}`,
      timestamp: new Date(from.getTime() + index),
      message: "checkout failed",
      attributes: {},
    })),
  );

  vi.spyOn(LogServices, "delegatedAdapters").mockReturnValue({
    splunk: { search },
  });

  return search;
};

const risingAfter =
  (...deploys: Date[]) =>
  ({ from }: { from: Date }) =>
    deploys.some((at) => from.getTime() === at.getTime()) ? 12 : 1;

describe("Watch Deploys", () => {
  useMemoryMongo(database, { clearAfterEach: true });

  afterEach(async () => {
    await network?.close();
    network = undefined as unknown as FactoryNetwork;
  });

  it("counts the errors before and after a GitHub deployment, and has the coder investigate a regression and open a revert", async () => {
    const at = ago(120);

    stubGitHub([{ id: 11, ref: "v2.4.0", at }]);

    const search = stubLogs(risingAfter(at));

    const artifacts = await watch(WATCH_DEPLOYS_SKILL_NAME, {
      logs: LOGS,
      errorQuery: "level=error service=checkout",
    });

    expect(artifactText(artifacts, "deploys.md")).toContain(
      `| v2.4.0 to production | ${at.toISOString()} | 1 | 12 | regression | Errors rose from 1 to 12. |`,
    );

    expect(artifactText(artifacts, "pull-request.md")).toBe(
      PULL_REQUEST_REPORT,
    );

    expect(
      search.mock.calls.map(([{ query, from, to }]) => [query, from, to]),
    ).toEqual([
      [
        "level=error service=checkout",
        new Date(at.getTime() - 30 * MINUTE_MS),
        at,
      ],
      [
        "level=error service=checkout",
        at,
        new Date(at.getTime() + 30 * MINUTE_MS),
      ],
    ]);

    const [investigation] = network.coder.investigations();

    expect(investigation?.text).toContain(
      "Errors rose after v2.4.0 to production was deployed",
    );

    expect(investigation?.text).toContain(
      "In the 30 minutes before it there were 1 errors, and in the 30 minutes after it 12",
    );

    const [pullRequest] = network.coder.pullRequests();

    expect(pullRequest?.text).toContain("with git revert");
    expect(pullRequest?.text).not.toContain("Fix the production error");

    expect(pullRequest?.input).toMatchObject({
      continueFrom: investigation?.id,
      monitorCi: true,
      draft: true,
    });

    expect(network.coder.reviewMonitors()).toHaveLength(1);

    await expect(
      IncidentModel.findOne({ source: "deploy" }).lean(),
    ).resolves.toMatchObject({
      status: "fixed",
      sourceKeys: [`deploy:github:v2.4.0:${at.toISOString()}`],
    });
  });

  it("judges a deploy once, so the next run starts no second investigation", async () => {
    const at = ago(120);

    stubGitHub([{ id: 11, ref: "v2.4.0", at }]);
    stubLogs(risingAfter(at));

    await watchGitHub();

    const second = await watchGitHub();

    expect(second).toContain("No deploy was recorded since");
    expect(second).not.toContain("regression");
    expect(network.coder.investigations()).toHaveLength(1);
    expect(network.coder.pullRequests()).toHaveLength(1);
  });

  it("leaves a deploy alone when the errors after it are no more than before", async () => {
    stubGitHub([{ id: 11, ref: "v2.4.0", at: ago(120) }]);
    stubLogs(() => 40);

    expect(await watchGitHub()).toContain("| 40 | 40 | steady |");
    expect(network.coder.investigations()).toHaveLength(0);
    await expect(IncidentModel.countDocuments()).resolves.toBe(0);
  });

  it("needs minErrors after the deploy, so a quiet service's few errors are no regression", async () => {
    stubGitHub([{ id: 11, ref: "v2.4.0", at: ago(120) }]);
    stubLogs(({ from }) => (from > ago(125) ? 9 : 0));

    expect(await watchGitHub()).toContain("| 0 | 9 | steady |");
    expect(network.coder.investigations()).toHaveLength(0);
  });

  it("waits for a deploy younger than the window, and judges it on a later run", async () => {
    const at = ago(10);

    stubGitHub([{ id: 11, ref: "v2.4.0", at }]);

    const search = stubLogs(risingAfter(at));

    expect(await watchGitHub()).toContain(
      "1 more deploy waits for a later run",
    );

    expect(search).not.toHaveBeenCalled();

    expect(await watchGitHub({ windowMinutes: 5 })).toContain("regression");
    expect(network.coder.investigations()).toHaveLength(1);
  });

  it("investigates one regression a run, and the next run takes the one after it", async () => {
    const first = ago(300);
    const second = ago(200);

    stubGitHub([
      { id: 12, ref: "v2.5.0", at: second },
      { id: 11, ref: "v2.4.0", at: first },
    ]);

    stubLogs(risingAfter(first, second));

    const report = await watchGitHub();

    expect(report).toContain("v2.4.0 to production");
    expect(report).not.toContain("v2.5.0 to production");
    expect(report).toContain("1 more deploy waits for a later run");
    expect(network.coder.investigations()).toHaveLength(1);

    expect(await watchGitHub()).toContain("v2.5.0 to production");
    expect(network.coder.investigations()).toHaveLength(2);
    expect(network.coder.investigations()[1]?.text).toContain("v2.5.0");
  });

  it("judges only so many deploys a run", async () => {
    stubGitHub(
      Array.from({ length: MAX_JUDGED_DEPLOYS + 2 }, (_, index) => ({
        id: index + 1,
        ref: `v1.${index}.0`,
        at: ago(600 - index * 40),
      })),
    );

    const search = stubLogs(() => 3);
    const report = await watchGitHub();

    expect(search).toHaveBeenCalledTimes(MAX_JUDGED_DEPLOYS * 2);
    expect(report).toContain("2 more deploys wait for a later run");
  });

  it("doesn't count a failed deployment as a deploy", async () => {
    stubGitHub([{ id: 11, ref: "v2.4.0", at: ago(120), state: "failure" }]);

    const search = stubLogs(risingAfter(ago(120)));

    expect(await watchGitHub()).toContain("No deploy was recorded since");
    expect(search).not.toHaveBeenCalled();
  });

  it("judges a deployment at its first success, though a later deployment has since made it inactive", async () => {
    const at = ago(120);

    stubGitHub([
      {
        id: 11,
        ref: "v2.4.0",
        at,
        later: [
          { state: "inactive", at: ago(20) },
          { state: "success", at: ago(110) },
        ],
      },
    ]);

    stubLogs(risingAfter(at));

    expect(await watchGitHub()).toContain(
      `| v2.4.0 to production | ${at.toISOString()} | 1 | 12 | regression |`,
    );
  });

  it("reads the repository's releases as deploys when it records no deployments", async () => {
    const at = ago(90);

    stubGitHub([], [{ tag: "v3.0.0", at }]);
    stubLogs(risingAfter(at));

    expect(await watchGitHub()).toContain(
      `| v3.0.0 | ${at.toISOString()} | 1 | 12 | regression |`,
    );

    expect(network.coder.investigations()[0]?.text).toContain(
      "https://github.com/acme/shop/releases/tag/v3.0.0",
    );
  });

  it("says it has no deploy source when the repository records neither deployments nor releases", async () => {
    stubGitHub([]);

    const search = stubLogs(() => 50);
    const report = await watchGitHub();

    expect(report).toContain(
      "acme/shop records no GitHub deployments and no published releases, so the factory has no deploy source for it and judged nothing",
    );

    expect(search).not.toHaveBeenCalled();
    expect(network.coder.investigations()).toHaveLength(0);
  });

  it("lists the deploys unjudged when no logs were chosen to count errors from", async () => {
    stubGitHub([{ id: 11, ref: "v2.4.0", at: ago(120) }]);

    const report = artifactText(
      await watch(WATCH_DEPLOYS_SKILL_NAME),
      "deploys.md",
    );

    expect(report).toContain("No logs were chosen");

    expect(report).toContain(
      "| not counted | not counted | unjudged | No error-rate source. |",
    );

    expect(network.coder.investigations()).toHaveLength(0);
  });

  it("lists a deploy unjudged when its errors can't be counted, and tries it again on the next run", async () => {
    const at = ago(120);

    stubGitHub([
      { id: 12, ref: "v2.5.0", at: ago(60) },
      { id: 11, ref: "v2.4.0", at },
    ]);

    vi.spyOn(LogServices, "delegatedAdapters").mockReturnValue({
      splunk: {
        search: async () => {
          throw new Error("Splunk answered 503");
        },
      },
    });

    const report = await watchGitHub();

    expect(report).toContain(
      "| unjudged | The errors couldn't be counted: Splunk answered 503. The next run tries again. |",
    );

    expect(report).not.toContain("v2.5.0 to production");
    expect(report).toContain("2 more deploys wait for a later run");
    expect(network.coder.investigations()).toHaveLength(0);

    stubLogs(risingAfter(at));

    expect(await watchGitHub()).toContain(
      `| v2.4.0 to production | ${at.toISOString()} | 1 | 12 | regression |`,
    );

    expect(network.coder.investigations()).toHaveLength(1);
  });

  it("passes over a deploy whose errors still can't be counted hours after it", async () => {
    stubGitHub([{ id: 11, ref: "v2.4.0", at: ago(400) }]);

    vi.spyOn(LogServices, "delegatedAdapters").mockReturnValue({
      splunk: {
        search: async () => {
          throw new Error("Splunk answered 503");
        },
      },
    });

    expect(await watchGitHub()).toContain(
      "The errors couldn't be counted: Splunk answered 503. It is passed over, since it was deployed too long ago to keep trying. |",
    );

    stubLogs(risingAfter(ago(400)));

    expect(await watchGitHub()).toContain("No deploy was recorded since");
    expect(network.coder.investigations()).toHaveLength(0);
  });

  it("only investigates, without a pull request, when pull requests are off", async () => {
    const at = ago(120);

    stubGitHub([{ id: 11, ref: "v2.4.0", at }]);
    stubLogs(risingAfter(at));

    await watchGitHub({ openPullRequest: false });

    expect(network.coder.investigations()).toHaveLength(1);
    expect(network.coder.pullRequests()).toHaveLength(0);
  });

  it("investigates a regression on the model its input chose, and has the coder agent investigate, revert and address review feedback on it too", async () => {
    const at = ago(120);

    stubGitHub([{ id: 11, ref: "v2.4.0", at }]);
    stubLogs(risingAfter(at));

    await watchGitHub({ model: "gpt-6.2-sol" });

    expect(network.chosenModels).toEqual(["gpt-6.2-sol"]);

    expect(network.coder.investigations()[0]?.input).toMatchObject({
      model: "gpt-6.2-sol",
    });

    expect(network.coder.pullRequests()[0]?.input).toMatchObject({
      model: "gpt-6.2-sol",
    });

    expect(network.coder.reviewMonitors()[0]?.config).toMatchObject({
      model: "gpt-6.2-sol",
      monitorCi: true,
    });
  });

  it("rejects a model whose provider has no API key", async () => {
    const requested = stubGitHub([{ id: 11, ref: "v2.4.0", at: ago(120) }]);

    await expect(watchGitHub({ model: "claude-opus-5-5" })).rejects.toThrow(
      "claude-opus-5-5 isn't available right now. Choose another model",
    );

    expect(network.chosenModels).toEqual([]);
    expect(requested).toEqual([]);
  });

  it("rejects a cron schedule on a model whose provider has no API key", async () => {
    network = await connectFactoryNetwork();

    await expect(
      network.requester.schedule(AGENT_ADDRESS, "Watch the deploys", {
        skill: WATCH_DEPLOYS_SKILL_NAME,
        cron: { expression: "*/15 * * * *" },
        input: { repository: REPOSITORY, model: "claude-opus-5-5" },
      }),
    ).rejects.toThrow(
      "claude-opus-5-5 isn't available right now. Choose another model",
    );
  });

  it("runs on a cron schedule or as a task, and has no trigger", async () => {
    network = await connectFactoryNetwork();

    stubGitHub([]);

    const schedule = await network.requester.schedule(
      AGENT_ADDRESS,
      "Watch the deploys",
      {
        skill: WATCH_DEPLOYS_SKILL_NAME,
        cron: { expression: "*/15 * * * *" },
        input: { repository: REPOSITORY },
      },
    );

    await schedule.end();

    await expect(
      network.requester.schedule(AGENT_ADDRESS, "Watch the deploys", {
        skill: WATCH_DEPLOYS_SKILL_NAME,
        trigger: {
          name: ISSUE_ASSIGNED_TRIGGER_NAME,
          config: { repository: REPOSITORY, label: "factory" },
        },
        input: { repository: REPOSITORY },
      }),
    ).rejects.toThrow(
      `has no trigger named "${ISSUE_ASSIGNED_TRIGGER_NAME}" for this skill`,
    );
  });
});

describe("Watch Sentry Deploys", () => {
  useMemoryMongo(database, { clearAfterEach: true });

  afterEach(async () => {
    await network?.close();
    network = undefined as unknown as FactoryNetwork;
  });

  it("reads the project's releases as deploys and counts its error events around each", async () => {
    const at = ago(120);

    const requested = stubFetch({
      "GET /api/0/projects/acme/shop/": { id: "42", slug: "shop" },
      "GET /api/0/organizations/acme/releases/": [
        {
          version: "shop@2.4.0",
          dateCreated: ago(130).toISOString(),
          dateReleased: at.toISOString(),
          url: "https://acme.example/releases/2.4.0",
        },
      ],
      "GET /api/0/organizations/acme/events/": (_body: unknown, url: URL) => ({
        data: [
          {
            "count()":
              url.searchParams.get("start") === at.toISOString() ? 80 : 20,
          },
        ],
      }),
    });

    const artifacts = await watch(
      WATCH_SENTRY_DEPLOYS_SKILL_NAME,
      { organization: "acme", project: "shop" },
      {},
    );

    expect(artifactText(artifacts, "deploys.md")).toContain(
      `| shop@2.4.0 | ${at.toISOString()} | 20 | 80 | regression |`,
    );

    const counts = requested.filter(({ url }) =>
      url.pathname.endsWith("/events/"),
    );

    expect(
      counts.map(({ url }) => Object.fromEntries(url.searchParams)),
    ).toEqual([
      {
        field: "count()",
        dataset: "errors",
        project: "42",
        start: new Date(at.getTime() - 30 * MINUTE_MS).toISOString(),
        end: at.toISOString(),
      },
      {
        field: "count()",
        dataset: "errors",
        project: "42",
        start: at.toISOString(),
        end: new Date(at.getTime() + 30 * MINUTE_MS).toISOString(),
      },
    ]);

    expect(requested.every(({ url }) => url.host === "us.sentry.io")).toBe(
      true,
    );

    expect(network.coder.investigations()[0]?.text).toContain("shop@2.4.0");
    expect(network.coder.pullRequests()[0]?.text).toContain("with git revert");

    await expect(
      IncidentModel.findOne({ source: "deploy" }).lean(),
    ).resolves.toMatchObject({
      sourceKeys: [`deploy:sentry:acme/shop:shop@2.4.0:${at.toISOString()}`],
    });
  });

  it("lists a release unjudged when Sentry's events query returns no count", async () => {
    stubFetch({
      "GET /api/0/projects/acme/shop/": { id: "42", slug: "shop" },
      "GET /api/0/organizations/acme/releases/": [
        {
          version: "shop@2.4.0",
          dateCreated: ago(130).toISOString(),
          dateReleased: ago(120).toISOString(),
        },
      ],
      "GET /api/0/organizations/acme/events/": { data: [] },
    });

    const artifacts = await watch(
      WATCH_SENTRY_DEPLOYS_SKILL_NAME,
      { organization: "acme", project: "shop" },
      {},
    );

    expect(artifactText(artifacts, "deploys.md")).toContain(
      "| unjudged | The errors couldn't be counted: Sentry's events query returned no count. The next run tries again. |",
    );

    expect(network.coder.investigations()).toHaveLength(0);
  });

  it("rejects a model whose provider has no API key", async () => {
    await expect(
      watch(
        WATCH_SENTRY_DEPLOYS_SKILL_NAME,
        { organization: "acme", project: "shop", model: "claude-opus-5-5" },
        {},
      ),
    ).rejects.toThrow(
      "claude-opus-5-5 isn't available right now. Choose another model",
    );

    expect(network.chosenModels).toEqual([]);
  });
});

describe("Watch Datadog Deploys", () => {
  useMemoryMongo(database, { clearAfterEach: true });

  afterEach(async () => {
    await network?.close();
    network = undefined as unknown as FactoryNetwork;
  });

  it("reads deploy events and sums the error metric around each", async () => {
    const at = ago(120);
    const atSeconds = String(Math.floor(at.getTime() / 1000));

    const points = (values: number[]) => ({
      status: "ok",
      series: [
        {
          metric: "trace.http.request.errors",
          tag_set: [],
          pointlist: values.map((value, index) => [
            at.getTime() + index * MINUTE_MS,
            value,
          ]),
        },
      ],
    });

    const datadog = fakeFetch([
      {
        method: "GET",
        path: "/api/v2/events",
        body: {
          data: [
            {
              id: "event-1",
              attributes: {
                timestamp: at.toISOString(),
                tags: ["version:2.4.0", "env:prod"],
                attributes: { title: "Deployed checkout" },
              },
            },
          ],
        },
      },
      {
        method: "GET",
        path: "/api/v1/query",
        matches: ({ url }) => url.searchParams.get("from") === atSeconds,
        body: points([30, 40, 50]),
      },
      { method: "GET", path: "/api/v1/query", body: points([5, 5]) },
    ]);

    const artifacts = await watch(
      WATCH_DATADOG_DEPLOYS_SKILL_NAME,
      {
        deployQuery: "source:github deploy service:checkout",
        errorMetric:
          "sum:trace.http.request.errors{service:checkout}.as_count()",
      },
      {
        datadog: {
          baseUrl: "https://api.datadoghq.com",
          config: { site: "datadoghq.com" },
          fetch: (request) => datadog.fetch(request),
        },
      },
    );

    expect(artifactText(artifacts, "deploys.md")).toContain(
      `| 2.4.0 to prod | ${at.toISOString()} | 10 | 120 | regression |`,
    );

    const [events] = datadog.requests.filter(
      ({ url }) => url.pathname === "/api/v2/events",
    );

    expect(events?.url.searchParams.get("filter[query]")).toBe(
      "source:github deploy service:checkout",
    );

    const queries = datadog.requests.filter(
      ({ url }) => url.pathname === "/api/v1/query",
    );

    expect(queries.map(({ url }) => url.searchParams.get("query"))).toEqual([
      "sum:trace.http.request.errors{service:checkout}.as_count()",
      "sum:trace.http.request.errors{service:checkout}.as_count()",
    ]);

    expect(network.coder.investigations()[0]?.text).toContain(
      "Errors rose after 2.4.0 to prod was deployed",
    );

    expect(network.coder.pullRequests()).toHaveLength(1);
  });

  it("rejects a model whose provider has no API key", async () => {
    await expect(
      watch(
        WATCH_DATADOG_DEPLOYS_SKILL_NAME,
        {
          errorMetric: "sum:trace.http.request.errors{*}.as_count()",
          model: "claude-opus-5-5",
        },
        {
          datadog: {
            baseUrl: "https://api.datadoghq.com",
            config: { site: "datadoghq.com" },
          },
        },
      ),
    ).rejects.toThrow(
      "claude-opus-5-5 isn't available right now. Choose another model",
    );

    expect(network.chosenModels).toEqual([]);
  });
});
