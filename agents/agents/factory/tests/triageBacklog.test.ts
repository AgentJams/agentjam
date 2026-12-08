import { DEFAULT_MODEL } from "@agentjam/lib-models";
import {
  foldUpdates,
  useMemoryMongo,
  watchUpdates,
} from "@agentjam/lib-testing";
import { TaskRejectedError } from "@agentjam/sdk";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_ADDRESS,
  TRIAGE_BACKLOG_SKILL_NAME,
} from "../src/agent/constants.js";
import { CLASSIFICATION_BUDGET } from "../src/backlog/constants.js";
import { BacklogEntryModel } from "../src/backlog/models.js";
import type { IssueClassification } from "../src/backlog/types.js";
import { database } from "../src/database/models.js";
import { stackFingerprint } from "../src/fingerprint/utils.js";
import { ISSUE_ASSIGNED_TRIGGER_NAME } from "../src/github/constants.js";
import { IncidentModel } from "../src/incidents/models.js";
import {
  artifactText,
  INVESTIGATION_MARKDOWN,
  promptText,
  PULL_REQUEST_REPORT,
  stubFetch,
  textStep,
  type ModelCall,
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

const PRINCIPAL = "guest:alice";

const STACK =
  "TypeError: Cannot read properties of undefined (reading 'total')\n" +
  "    at applyCoupon (src/checkout/coupon.ts:42:18)\n" +
  "    at checkout (src/checkout/index.ts:10:3)";

const FINGERPRINT = stackFingerprint(STACK)!.fingerprint;

const issueUrl = (number: number) =>
  `https://github.com/acme/shop/issues/${number}`;

const issue = (
  number: number,
  title: string,
  fields: Record<string, unknown> = {},
) => ({
  number,
  node_id: `I_${number}`,
  title,
  body: `${title}.`,
  html_url: issueUrl(number),
  state: "open",
  labels: [],
  ...fields,
});

const classified = (
  number: number,
  fields: Partial<IssueClassification> = {},
): IssueClassification => ({
  number,
  kind: "feature",
  clarity: "clear",
  effort: "moderate",
  labels: [],
  duplicateOf: null,
  reason: "It asks for a new capability.",
  ...fields,
});

const isClassification = (call: ModelCall) =>
  promptText(call).includes("You triage a GitHub repository's open issues");

const triageModel = (classifications: IssueClassification[]) =>
  new MockLanguageModelV4({
    modelId: "gpt-6-luna",
    doGenerate: async (call) =>
      textStep(
        JSON.stringify(
          isClassification(call)
            ? {
                issues: classifications.filter(({ number }) =>
                  promptText(call).includes(`#${number}: `),
                ),
              }
            : { duplicateOf: null, reason: "It is a new problem." },
        ),
      ),
  });

const stubGitHub = (issues: ReturnType<typeof issue>[]) =>
  stubFetch({
    "GET /repos/acme/shop/issues": issues,
    "GET /repos/acme/shop/labels": [
      { name: "bug" },
      { name: "Duplicate" },
      { name: "approved" },
    ],
    ...Object.fromEntries(
      issues.flatMap(({ number, ...rest }) => [
        [`GET /repos/acme/shop/issues/${number}`, { number, ...rest }],
        [`GET /repos/acme/shop/issues/${number}/comments`, []],
        [`POST /repos/acme/shop/issues/${number}/labels`, []],
        [
          `POST /repos/acme/shop/issues/${number}/comments`,
          { html_url: `${issueUrl(number)}#comment` },
        ],
      ]),
    ),
  });

let network: FactoryNetwork;

const triage = async (input: Record<string, unknown> = {}) => {
  const task = await network.requester.propose(AGENT_ADDRESS, "Triage", {
    skill: TRIAGE_BACKLOG_SKILL_NAME,
    input: { repository: REPOSITORY, ...input },
  });

  return artifactText(await task.result(), "backlog.md");
};

const written = (requested: ReturnType<typeof stubFetch>) =>
  requested
    .filter(({ method }) => method !== "GET")
    .map(({ method, url, body }) => ({
      request: `${method} ${url.pathname.replace("/repos/acme/shop", "")}`,
      body,
    }));

const outcomes = async () =>
  Object.fromEntries(
    (await BacklogEntryModel.find({}).lean()).map(
      ({ issue: number, outcome }) => [number, outcome],
    ),
  );

describe("Triage Backlog", () => {
  useMemoryMongo(database, { clearAfterEach: true });

  afterEach(async () => {
    await network?.close();
  });

  it("marks an issue a duplicate by its stack trace's fingerprint, without asking the model about it", async () => {
    await IncidentModel.create({
      principal: PRINCIPAL,
      repository: REPOSITORY,
      source: "error",
      sourceKeys: ["sentry:acme/shop:4501"],
      title: "ReferenceError in loadCart",
      status: "fixed",
      fingerprint: "feedfacefeedface",
      pullRequestUrl: "https://github.com/acme/shop/pull/8",
    });

    const incidentStack =
      "ReferenceError: cart is not defined\n    at loadCart (src/cart/load.ts:7:11)";

    await IncidentModel.updateOne(
      {},
      { fingerprint: stackFingerprint(incidentStack)!.fingerprint },
    );

    const requested = stubGitHub([
      issue(9, "Cart fails to load", { body: incidentStack }),
      issue(7, "Checkout crashes with a coupon", { body: STACK }),
      issue(3, "Coupon crash", { body: `Seen today:\n${STACK}` }),
    ]);

    const model = triageModel([
      classified(3, { kind: "bug", labels: ["bug"] }),
    ]);

    network = await connectFactoryNetwork(model);

    const report = await triage({ maxFixes: 0, maxInvestigations: 0 });

    expect(written(requested)).toEqual([
      {
        request: "POST /issues/9/comments",
        body: {
          body: expect.stringContaining("https://github.com/acme/shop/pull/8"),
        },
      },
      { request: "POST /issues/9/labels", body: { labels: ["Duplicate"] } },
      {
        request: "POST /issues/7/comments",
        body: {
          body: expect.stringContaining(`#3 (fingerprint ${FINGERPRINT})`),
        },
      },
      { request: "POST /issues/7/labels", body: { labels: ["Duplicate"] } },
      { request: "POST /issues/3/labels", body: { labels: ["bug"] } },
    ]);

    const classifications = model.doGenerateCalls.filter(isClassification);

    expect(classifications).toHaveLength(1);
    expect(promptText(classifications[0]!)).toContain("#3: Coupon crash");
    expect(promptText(classifications[0]!)).not.toContain("#7: ");
    expect(promptText(classifications[0]!)).not.toContain("#9: ");

    expect(report).toContain("## Duplicates");

    expect(report).toContain(
      `Its stack trace is that of #3 (fingerprint ${FINGERPRINT}).`,
    );

    await expect(outcomes()).resolves.toEqual({
      9: "duplicate",
      7: "duplicate",
      3: "labeled",
    });

    expect(network.coder.onTask).not.toHaveBeenCalled();
  });

  it("adds only labels the repository has and the issue lacks, and only says an issue may duplicate one it reads like", async () => {
    const requested = stubGitHub([
      issue(5, "Totals are wrong again", { labels: [{ name: "bug" }] }),
      issue(4, "Totals are wrong", { labels: ["approved"] }),
    ]);

    network = await connectFactoryNetwork(
      triageModel([
        classified(5, { kind: "bug", labels: ["bug"], duplicateOf: 4 }),
        classified(4, {
          kind: "bug",
          effort: "hard",
          labels: ["bug", "wontfix"],
        }),
      ]),
    );

    const report = await triage();

    expect(written(requested)).toEqual([
      {
        request: "POST /issues/5/comments",
        body: {
          body: expect.stringContaining("may report the same problem as #4"),
        },
      },
      { request: "POST /issues/4/labels", body: { labels: ["bug"] } },
    ]);

    expect(report).toContain("It may report the same problem as #4.");
    await expect(outcomes()).resolves.toEqual({ 5: "duplicate", 4: "labeled" });
  });

  it("asks the coder to reproduce unclear bugs and comments what it found, for no more issues than a run may", async () => {
    const requested = stubGitHub([
      issue(6, "It is broken"),
      issue(2, "Something fails sometimes"),
    ]);

    network = await connectFactoryNetwork(
      triageModel([
        classified(6, { kind: "bug", clarity: "unclear" }),
        classified(2, { kind: "bug", clarity: "unclear" }),
      ]),
    );

    const report = await triage({ maxInvestigations: 1, baseBranch: "main" });

    const investigations = network.coder.investigations();

    expect(investigations).toHaveLength(1);

    expect(investigations[0]?.input).toEqual({
      repository: REPOSITORY,
      model: DEFAULT_MODEL,
      baseBranch: "main",
    });

    expect(investigations[0]?.text).toContain("#6: It is broken");
    expect(investigations[0]?.text).toContain("Try to reproduce it");

    expect(written(requested)).toEqual([
      {
        request: "POST /issues/6/comments",
        body: { body: expect.stringContaining(INVESTIGATION_MARKDOWN) },
      },
    ]);

    expect(report).toContain(
      "agentjam/coder reproduced it, with medium confidence in the cause.",
    );

    expect(report).toContain(
      "This run had started as many reproductions as it may, so the next run takes it up.",
    );

    await expect(outcomes()).resolves.toEqual({ 6: "reproduced" });
    expect(network.coder.pullRequests()).toEqual([]);

    await triage({ maxInvestigations: 1 });

    expect(network.coder.investigations()).toHaveLength(2);
    expect(network.coder.investigations()[1]?.text).toContain("#2: ");
  });

  it("sends clear, easy issues to a fix that closes them, and starts no more fixes than a run may", async () => {
    const requested = stubGitHub([
      issue(12, "Typo in the README"),
      issue(11, "Total is off by a cent"),
      issue(10, "Add wishlists"),
    ]);

    network = await connectFactoryNetwork(
      triageModel([
        classified(12, { kind: "chore", effort: "easy" }),
        classified(11, { kind: "bug", effort: "easy" }),
        classified(10, { kind: "feature", effort: "easy" }),
      ]),
    );

    const report = await triage({ draft: true });

    const pullRequests = network.coder.pullRequests();

    expect(pullRequests).toHaveLength(1);

    expect(pullRequests[0]?.input).toEqual({
      repository: REPOSITORY,
      model: DEFAULT_MODEL,
      draft: true,
      linkIssue: { url: issueUrl(12), closes: true },
      monitorCi: true,
    });

    expect(pullRequests[0]?.text).toContain("Typo in the README");
    expect(network.coder.reviewMonitors()).toHaveLength(1);

    expect(written(requested)).toEqual([
      {
        request: "POST /issues/12/comments",
        body: {
          body: "AgentJam's factory agent opened https://github.com/acme/shop/pull/8 for this issue.",
        },
      },
    ]);

    expect(report).toContain("## Sent to a fix");
    expect(report).toContain(PULL_REQUEST_REPORT.split("\n")[0]);

    expect(report).toContain(
      "This run had started as many fixes as it may, so the next run takes it up.",
    );

    await expect(outcomes()).resolves.toEqual({ 12: "fix", 10: "left" });

    await expect(
      IncidentModel.findOne({ sourceKeys: "github:acme/shop#12" }).lean(),
    ).resolves.toMatchObject({ source: "issue", status: "fixed" });
  });

  it("only fixes issues a maintainer labeled when the input names a fix label", async () => {
    stubGitHub([
      issue(12, "Typo in the README"),
      issue(11, "Total is off by a cent", { labels: [{ name: "approved" }] }),
    ]);

    network = await connectFactoryNetwork(
      triageModel([
        classified(12, { kind: "chore", effort: "easy" }),
        classified(11, { kind: "bug", effort: "easy" }),
      ]),
    );

    await triage({ fixLabel: "approved", maxFixes: 3 });

    expect(network.coder.pullRequests().map(({ input }) => input)).toEqual([
      expect.objectContaining({
        linkIssue: { url: issueUrl(11), closes: true },
      }),
    ]);

    await expect(outcomes()).resolves.toEqual({ 12: "left", 11: "fix" });
  });

  it("triages each issue once, and leaves pull requests and issues the factory already handles alone", async () => {
    await IncidentModel.create({
      principal: PRINCIPAL,
      repository: REPOSITORY,
      source: "issue",
      sourceKeys: ["github:acme/shop#21"],
      title: "Assigned earlier",
      status: "fixing",
    });

    const requested = stubGitHub([
      issue(22, "A pull request", { pull_request: {} }),
      issue(21, "Assigned earlier"),
      issue(20, "Add wishlists"),
    ]);

    const model = triageModel([classified(20, { labels: ["bug"] })]);

    network = await connectFactoryNetwork(model);

    const first = await triage();

    expect(first).toContain(
      "The factory already handles this issue as an incident, which is fixing.",
    );

    expect(first).not.toContain("A pull request");
    await expect(outcomes()).resolves.toEqual({ 21: "left", 20: "labeled" });

    const writes = written(requested).length;
    const calls = model.doGenerateCalls.length;

    await expect(triage()).resolves.toContain(
      "No open issue was left to triage.",
    );

    expect(written(requested)).toHaveLength(writes);
    expect(model.doGenerateCalls).toHaveLength(calls);
  });

  it("classifies within its budget, and leaves what it couldn't classify for the next run", async () => {
    stubGitHub([issue(31, "Add wishlists"), issue(30, "Add gift cards")]);

    const model = triageModel([]);

    network = await connectFactoryNetwork(model);

    await expect(triage()).resolves.toContain(
      "Issues #31, #30 couldn't be classified: The classification couldn't be read after 2 drafts",
    );

    expect(model.doGenerateCalls).toHaveLength(2);

    vi.spyOn(CLASSIFICATION_BUDGET, "maxCents", "get").mockReturnValue(0);

    await expect(triage()).resolves.toContain(
      "Issues #31, #30 weren't classified, since the run's classification budget was used up.",
    );

    expect(model.doGenerateCalls).toHaveLength(2);
    await expect(outcomes()).resolves.toEqual({});
  });

  it("shows reading the backlog and classifying each chunk of it, failing a chunk that couldn't be classified", async () => {
    stubGitHub([issue(31, "Add wishlists"), issue(30, "Add gift cards")]);
    network = await connectFactoryNetwork(triageModel([]));

    const task = await network.requester.propose(AGENT_ADDRESS, "Triage", {
      skill: TRIAGE_BACKLOG_SKILL_NAME,
      input: { repository: REPOSITORY },
    });

    const updates = watchUpdates(task);
    await task.result();

    expect(
      foldUpdates(updates).map(({ text, status }) => [text, status]),
    ).toEqual([
      ["Read acme/shop's open issues", "completed"],
      ["Classifying issues #31, #30", "failed"],
    ]);
  });

  it("classifies on the model its input chose, and has the coder agent reproduce, fix and address review feedback on it too", async () => {
    stubGitHub([issue(6, "It is broken"), issue(12, "Typo in the README")]);

    const model = triageModel([
      classified(6, { kind: "bug", clarity: "unclear" }),
      classified(12, { kind: "chore", effort: "easy" }),
    ]);

    network = await connectFactoryNetwork(model);

    await triage({ model: "gpt-6.2-sol" });

    expect(network.chosenModels).toEqual(["gpt-6.2-sol"]);
    expect(model.doGenerateCalls.filter(isClassification)).toHaveLength(1);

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
    const requested = stubGitHub([issue(6, "It is broken")]);

    network = await connectFactoryNetwork();

    await expect(triage({ model: "claude-opus-5-5" })).rejects.toThrow(
      "claude-opus-5-5 isn't available right now. Choose another model",
    );

    expect(network.chosenModels).toEqual([]);
    expect(requested).toEqual([]);
  });

  it("rejects a cron schedule on a model whose provider has no API key", async () => {
    network = await connectFactoryNetwork();

    await expect(
      network.requester.schedule(AGENT_ADDRESS, "Triage the backlog", {
        skill: TRIAGE_BACKLOG_SKILL_NAME,
        cron: { expression: "0 9 * * *" },
        input: { repository: REPOSITORY, model: "claude-opus-5-5" },
      }),
    ).rejects.toThrow(
      "claude-opus-5-5 isn't available right now. Choose another model",
    );
  });

  it("runs on a cron schedule, and rejects a trigger", async () => {
    stubGitHub([]);

    network = await connectFactoryNetwork();

    const schedule = await network.requester.schedule(
      AGENT_ADDRESS,
      "Triage the backlog daily",
      {
        skill: TRIAGE_BACKLOG_SKILL_NAME,
        cron: { expression: "0 9 * * *" },
        input: { repository: REPOSITORY },
      },
    );

    await schedule.end();

    await expect(
      network.requester.schedule(AGENT_ADDRESS, "Triage the backlog", {
        skill: TRIAGE_BACKLOG_SKILL_NAME,
        trigger: {
          name: ISSUE_ASSIGNED_TRIGGER_NAME,
          config: { repository: REPOSITORY, label: "factory" },
        },
        input: { repository: REPOSITORY },
      }),
    ).rejects.toThrow(TaskRejectedError);
  });
});
