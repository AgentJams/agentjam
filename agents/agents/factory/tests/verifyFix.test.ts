import { useMemoryMongo } from "@agentjam/lib-testing";
import { TaskRejectedError, type IncomingTask } from "@agentjam/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_ADDRESS,
  VERIFY_FIX_SKILL_NAME,
} from "../src/agent/constants.js";
import { database } from "../src/database/models.js";
import { stackFingerprint } from "../src/fingerprint/utils.js";
import { ISSUE_ASSIGNED_TRIGGER_NAME } from "../src/github/constants.js";
import { IncidentModel } from "../src/incidents/models.js";
import { IncidentServices } from "../src/incidents/services.js";
import { LogServices } from "../src/logs/services.js";
import type { LogRecord, LogSearch } from "../src/logs/types.js";
import { MAX_VERIFIED_INCIDENTS } from "../src/verification/constants.js";
import { artifactText, createMockModel, stubFetch } from "./fakes.js";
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

const PRINCIPAL = "guest:alice";

const PULL_REQUEST_URL = "https://github.com/acme/shop/pull/8";

const ISSUE_URL = "https://github.com/acme/shop/issues/5";

const SOURCE_KEY = "sentry:acme/shop:4501";

const STACK =
  "TypeError: Cannot read properties of undefined (reading 'total')\n" +
  "    at applyCoupon (src/checkout/coupon.ts:42:18)\n" +
  "    at checkout (src/checkout/index.ts:10:3)";

const OTHER_STACK =
  "TypeError: Cannot read properties of null (reading 'id')\n" +
  "    at loadCart (src/cart/load.ts:7:11)";

const HOUR_MS = 60 * 60_000;

const ago = (hours: number) => new Date(Date.now() - hours * HOUR_MS);

let network: FactoryNetwork;

const seedFix = (fields: Record<string, unknown> = {}) =>
  IncidentModel.create({
    principal: PRINCIPAL,
    repository: REPOSITORY,
    source: "error",
    sourceKeys: [SOURCE_KEY],
    title: "TypeError in applyCoupon",
    status: "fixed",
    pullRequestUrl: PULL_REQUEST_URL,
    lastReportedAt: ago(100),
    ...fields,
  });

const stubPullRequest = (pullRequest: Record<string, unknown>) =>
  stubFetch({
    "GET /repos/acme/shop/pulls/8": {
      number: 8,
      html_url: PULL_REQUEST_URL,
      ...pullRequest,
    },
    "POST /repos/acme/shop/issues/5/comments": { html_url: `${ISSUE_URL}#c1` },
    "PATCH /repos/acme/shop/issues/5": { html_url: ISSUE_URL, state: "open" },
  });

const merged = (hoursAgo: number) => ({
  state: "closed",
  merged_at: ago(hoursAgo).toISOString(),
});

const LOGS = { splunk: {} };

const verify = async (input: Record<string, unknown> = {}) => {
  const task = await network.requester.propose(AGENT_ADDRESS, "Verify", {
    skill: VERIFY_FIX_SKILL_NAME,
    input: { repository: REPOSITORY, ...input },
  });

  return artifactText(await task.result(), "verification.md");
};

const stored = () => IncidentModel.findOne({ sourceKeys: SOURCE_KEY }).lean();

const stubLogs = (records: Partial<LogRecord>[]) => {
  const search = vi.fn(async (_search: LogSearch) =>
    records.map((record) => ({
      timestamp: ago(1),
      message: "",
      attributes: {},
      ...record,
    })),
  );

  vi.spyOn(LogServices, "delegatedAdapters").mockReturnValue({
    splunk: { search },
  });

  return search;
};

describe("Verify Fix", () => {
  useMemoryMongo(database, { clearAfterEach: true });

  afterEach(async () => {
    await network?.close();
  });

  it("learns of the merge from the pull request, and marks a fix that stayed quiet for the watch period verified", async () => {
    await seedFix();

    const pullRequest = merged(80);
    const requested = stubPullRequest(pullRequest);

    network = await connectFactoryNetwork();

    const report = await verify();

    expect(report).toContain("1 verified.");
    expect(report).toContain("It stayed quiet for the 3 days it was watched.");

    await expect(stored()).resolves.toMatchObject({
      status: "verified",
      mergedAt: new Date(pullRequest.merged_at),
      verifiedAt: expect.any(Date),
    });

    expect(requested.map(({ method }) => method)).toEqual(["GET"]);
  });

  it("reopens the incident and its issue when it was reported again after the fix reached production", async () => {
    await seedFix({ issueUrl: ISSUE_URL, lastReportedAt: ago(2) });

    const requested = stubPullRequest(merged(10));

    network = await connectFactoryNetwork();

    const report = await verify();

    expect(report).toContain("## Recurred after the fix");
    expect(report).toContain("The incident was reported again at");
    expect(report).toContain(`${ISSUE_URL} was reopened`);

    await expect(stored()).resolves.toMatchObject({
      status: "recurred",
      recurredAt: expect.any(Date),
    });

    expect(
      requested.map(({ method, url }) => `${method} ${url.pathname}`),
    ).toEqual([
      "GET /repos/acme/shop/pulls/8",
      "POST /repos/acme/shop/issues/5/comments",
      "PATCH /repos/acme/shop/issues/5",
    ]);

    expect(requested[1]?.body).toMatchObject({
      body: expect.stringContaining(PULL_REQUEST_URL),
    });

    expect(requested[2]?.body).toEqual({ state: "open" });

    const triage = await IncidentServices.triage(
      createMockModel(),
      {} as IncomingTask,
      {
        principal: PRINCIPAL,
        repository: REPOSITORY,
        source: "error",
        sourceKey: SOURCE_KEY,
        title: "TypeError in applyCoupon",
        evidence: STACK,
      },
    );

    expect(triage).toMatchObject({
      kind: "new",
      incident: { status: "investigating" },
    });
  });

  it("counts a repeat of a filed report as a sighting, which a fix is then judged by", async () => {
    const incident = await seedFix();

    const triage = await IncidentServices.triage(
      createMockModel(),
      {} as IncomingTask,
      {
        principal: PRINCIPAL,
        repository: REPOSITORY,
        source: "error",
        sourceKey: SOURCE_KEY,
        title: "TypeError in applyCoupon",
        evidence: STACK,
      },
    );

    expect(triage.kind).toBe("repeat");

    expect(triage.incident.lastReportedAt!.getTime()).toBeGreaterThan(
      incident.lastReportedAt!.getTime(),
    );

    stubPullRequest(merged(10));

    network = await connectFactoryNetwork();

    await expect(verify()).resolves.toContain("1 recurred after the fix.");
  });

  it("counts the logs since the fix that carry the incident's fingerprint, and no other error of the same type", async () => {
    const { fingerprint } = stackFingerprint(STACK)!;

    await seedFix({ fingerprint, errorType: "TypeError" });

    const pullRequest = merged(10);

    stubPullRequest(pullRequest);

    const search = stubLogs([
      { id: "1", message: STACK },
      { id: "2", message: OTHER_STACK },
      { id: "3", message: "checkout failed", attributes: { stack: STACK } },
      { id: "4", message: "TypeError mentioned without a trace" },
    ]);

    network = await connectFactoryNetwork(createMockModel(), LOGS);

    const report = await verify({ logs: { provider: "splunk" } });

    expect(report).toContain(
      `2 logs since the fix carry the incident's fingerprint ${fingerprint}.`,
    );

    expect(report).toContain("## Recurred after the fix");

    const searched = search.mock.calls[0]?.[0];

    expect(searched?.query).toBe("TypeError");

    expect(searched?.from.getTime()).toBe(
      new Date(pullRequest.merged_at).getTime() + HOUR_MS,
    );

    await expect(stored()).resolves.toMatchObject({ status: "recurred" });
  });

  it("keeps watching a fix whose logs show only other errors, and says when the logs couldn't be searched", async () => {
    const { fingerprint } = stackFingerprint(STACK)!;

    await seedFix({ fingerprint, errorType: "TypeError" });

    stubPullRequest(merged(10));
    stubLogs([{ id: "2", message: OTHER_STACK }]);

    network = await connectFactoryNetwork(createMockModel(), LOGS);

    const quiet = await verify({ logs: { provider: "splunk" } });

    expect(quiet).toContain("## Holding so far");
    expect(quiet).toContain("0 logs since the fix carry");
    expect(quiet).toContain("It is watched until");

    vi.spyOn(LogServices, "delegatedAdapters").mockReturnValue({
      splunk: {
        search: async () => {
          throw new Error("Splunk answered 503");
        },
      },
    });

    await expect(verify({ logs: { provider: "splunk" } })).resolves.toContain(
      "The logs couldn't be searched: Splunk answered 503",
    );

    await expect(stored()).resolves.toMatchObject({ status: "fixed" });
  });

  it("doesn't count errors from before the fix reached production", async () => {
    await seedFix({ lastReportedAt: ago(0.1) });

    stubPullRequest(merged(0.5));

    network = await connectFactoryNetwork();

    const report = await verify();

    expect(report).toContain("## Merged, not yet in production");

    await expect(stored()).resolves.toMatchObject({
      status: "fixed",
      mergedAt: expect.any(Date),
    });

    await expect(verify({ settleMinutes: 0 })).resolves.toContain(
      "## Recurred after the fix",
    );
  });

  it("waits for an open pull request, and marks the incident unfixed again when it was closed without merging", async () => {
    await seedFix();

    stubPullRequest({ state: "open", merged_at: null });

    network = await connectFactoryNetwork();

    await expect(verify()).resolves.toContain("## Waiting for the merge");
    await expect(stored()).resolves.toMatchObject({ status: "fixed" });

    stubPullRequest({ state: "closed", merged_at: null });

    await expect(verify()).resolves.toContain(
      `${PULL_REQUEST_URL} was closed without merging, so the incident is unfixed again.`,
    );

    const incident = await stored();

    expect(incident?.status).toBe("unfixed");
    expect(incident?.pullRequestUrl).toBeUndefined();
  });

  it("verifies only the requester's fixes, and no more than a run's worth of them", async () => {
    await seedFix({ principal: "guest:mallory" });

    await IncidentModel.insertMany(
      Array.from({ length: MAX_VERIFIED_INCIDENTS + 1 }, (_, index) => ({
        principal: PRINCIPAL,
        repository: REPOSITORY,
        source: "error",
        sourceKeys: [`sentry:acme/shop:${index}`],
        title: `Error ${index}`,
        status: "fixed",
        pullRequestUrl: PULL_REQUEST_URL,
      })),
    );

    const requested = stubPullRequest({ state: "open", merged_at: null });

    network = await connectFactoryNetwork();

    const report = await verify();

    expect(requested).toHaveLength(MAX_VERIFIED_INCIDENTS);

    expect(report).toContain(
      `${MAX_VERIFIED_INCIDENTS} waiting for the merge.`,
    );

    expect(report).toContain(
      "1 more fix is being watched and will be checked by the next run.",
    );

    expect(report).not.toContain("TypeError in applyCoupon");

    await expect(
      verify({ incident: (await stored())!._id.toString() }),
    ).rejects.toThrow(/no incident/i);
  });

  it("says so when the named incident has no fix to verify", async () => {
    await seedFix({ status: "dismissed", pullRequestUrl: undefined });

    stubPullRequest({});

    network = await connectFactoryNetwork();

    await expect(verify({ incident: SOURCE_KEY })).resolves.toContain(
      "The incident is dismissed, so it has no fix being watched.",
    );
  });

  it("runs on a cron schedule, and rejects a trigger", async () => {
    stubPullRequest({});

    network = await connectFactoryNetwork();

    const schedule = await network.requester.schedule(
      AGENT_ADDRESS,
      "Verify the fixes hourly",
      {
        skill: VERIFY_FIX_SKILL_NAME,
        cron: { expression: "0 * * * *" },
        input: { repository: REPOSITORY },
      },
    );

    await schedule.end();

    await expect(
      network.requester.schedule(AGENT_ADDRESS, "Verify the fixes", {
        skill: VERIFY_FIX_SKILL_NAME,
        trigger: {
          name: ISSUE_ASSIGNED_TRIGGER_NAME,
          config: { repository: REPOSITORY, label: "factory" },
        },
        input: { repository: REPOSITORY },
      }),
    ).rejects.toThrow(TaskRejectedError);
  });
});
