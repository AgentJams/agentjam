import { DEFAULT_MODEL, type SupportedModel } from "@agentjam/lib-models";
import { useMemoryMongo } from "@agentjam/lib-testing";
import {
  attachment,
  create,
  MemoryRelay,
  TaskRejectedError,
  type Agent,
} from "@agentjam/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_ADDRESS,
  INVESTIGATE_BUG_REPORT_SKILL_NAME,
} from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import type { Email } from "../src/bugReports/types.js";
import {
  CODER_AGENT_NAME,
  MONITOR_REVIEWS_SKILL_NAME,
  REVIEW_FEEDBACK_TRIGGER_NAME,
} from "../src/coder/constants.js";
import { database } from "../src/database/models.js";
import { stackFingerprint } from "../src/fingerprint/utils.js";
import { IncidentModel } from "../src/incidents/models.js";
import { STACK_TRACE } from "./evidence.js";
import {
  artifactText,
  createAccount,
  createFakeCoder,
  createMockModel,
  INVESTIGATION_MARKDOWN,
  PULL_REQUEST_REPORT,
  REAL_BUG,
  stubFetch,
} from "./fakes.js";

vi.mock("../src/connections/constants.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  githubOAuth: {
    provider: "github",
    scopes: ["repo"],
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

const PRINCIPAL = "guest:alice";

const ISSUE_URL = "https://github.com/acme/shop/issues/41";

const CODER_INSTALL_URL =
  "https://github.com/apps/agentjam-coder/installations/new";

const EMAIL: Email = {
  messageId: "<CA+bug-1@mail.example.com>",
  from: "Pat Customer <pat@example.com>",
  to: "support@acme.example.com",
  subject: "Coupon makes my total $0.01 off",
  date: "2026-11-17T09:30:00Z",
  bodyText: "When I apply SAVE10 to a $19.99 cart, checkout charges $17.98.",
  labels: ["bug"],
};

const LOG_LINES = "WARN checkout total mismatch: expected 17.99 got 17.98";

// INVARIANT: the trace has frames, so it has a fingerprint, which tests/fingerprint.test.ts pins.
const STACK_FINGERPRINT = stackFingerprint(STACK_TRACE)!.fingerprint;

const CRASH_EMAIL: Email = {
  ...EMAIL,
  messageId: "<CA+crash-1@mail.example.com>",
  subject: "Checkout crashes with a coupon",
  bodyText: `Checkout fails when I apply a coupon. Support sent me this:\n\n${STACK_TRACE}\n\nThanks, Pat`,
};

let agents: Agent[];
let requester: Agent;
let coder: ReturnType<typeof createFakeCoder>;
let chosenModels: SupportedModel[];

const connectAgents = async (
  model = createMockModel(),
  coderGitHub = createAccount("github"),
) => {
  const network = new MemoryRelay();

  coder = createFakeCoder(coderGitHub);
  chosenModels = [];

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

  agents = [
    requester,
    await factoryHandle.connect(
      AgentServices.connection((choice) => {
        chosenModels.push(choice);

        return model;
      }),
    ),
    await coderHandle.connect({ onTask: coder.onTask }),
  ];
};

const proposeEmailReport = (
  input: Record<string, unknown> = {},
  email = EMAIL,
) =>
  requester.propose(AGENT_ADDRESS, "Investigate this bug report", {
    skill: INVESTIGATE_BUG_REPORT_SKILL_NAME,
    input: { repository: REPOSITORY, ...input },
    attachments: [
      attachment(JSON.stringify(email), {
        name: "email.json",
        mimeType: "application/json",
      }),
      attachment(LOG_LINES, { name: "checkout.log", mimeType: "text/plain" }),
    ],
  });

const findEmailIncident = () =>
  IncidentModel.findOne({ sourceKeys: `email:${EMAIL.messageId}` }).lean();

const stubGitHubIssues = () =>
  stubFetch({
    [`POST /repos/${REPOSITORY}/issues`]: {
      number: 41,
      title: EMAIL.subject,
      body: "",
      html_url: ISSUE_URL,
    },
    [`POST /repos/${REPOSITORY}/issues/41/comments`]: {
      html_url: `${ISSUE_URL}#issuecomment-1`,
    },
  });

useMemoryMongo(database);

beforeEach(async () => {
  await IncidentModel.deleteMany({});
});

afterEach(async () => {
  await Promise.all(agents.map((agent) => agent.close()));
});

describe("Investigate Bug Report", () => {
  it("files an issue and has the coder agent fix a real bug from a mail follow-up, with the report's files but not its email", async () => {
    await connectAgents();

    const requested = stubGitHubIssues();
    const task = await proposeEmailReport();
    const artifacts = await task.result();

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

    expect(investigation?.text).toContain(EMAIL.bodyText);
    expect(investigation?.text).toContain(LOG_LINES);
    expect(investigation?.text).not.toContain(EMAIL.from);

    expect(investigation?.attachments.map(({ name }) => name)).toEqual([
      "checkout.log",
    ]);

    await expect(investigation?.attachments[0]?.text()).resolves.toBe(
      LOG_LINES,
    );

    const issueRequest = requested.find(({ method }) => method === "POST");

    expect(issueRequest?.body).toEqual({
      title: EMAIL.subject,
      body: expect.stringContaining(REAL_BUG.rootCause),
    });

    const [pullRequest] = coder.pullRequests();

    expect(pullRequest?.input).toEqual({
      repository: REPOSITORY,
      model: DEFAULT_MODEL,
      draft: false,
      linkIssue: { url: ISSUE_URL, closes: true },
      continueFrom: investigation?.id,
      monitorCi: true,
    });

    expect(pullRequest?.text).toContain(REAL_BUG.suggestedFix);

    expect(pullRequest?.attachments.map(({ name }) => name)).toEqual([
      "checkout.log",
    ]);

    await vi.waitFor(() => expect(coder.reviewMonitors()).toHaveLength(1));

    expect(coder.reviewMonitors()[0]).toMatchObject({
      skill: MONITOR_REVIEWS_SKILL_NAME,
      trigger: REVIEW_FEEDBACK_TRIGGER_NAME,
      config: {
        repository: REPOSITORY,
        pullRequest: 8,
        model: DEFAULT_MODEL,
        monitorCi: true,
      },
    });

    const incident = await findEmailIncident();

    expect(incident).toMatchObject({
      source: "bug_report",
      sourceKeys: [`email:${EMAIL.messageId}`],
      status: "fixed",
      issueUrl: ISSUE_URL,
      pullRequestUrl: "https://github.com/acme/shop/pull/8",
    });
  });

  it("asks for the coder agent's GitHub App when the task is proposed", async () => {
    const coderGitHub = createAccount("github", CODER_INSTALL_URL);

    await connectAgents(createMockModel(), coderGitHub);

    const task = await proposeEmailReport(
      {},
      { ...EMAIL, messageId: "<CA+connect@mail.example.com>" },
    );

    const coderAction = expect.objectContaining({
      provider: "github",
      url: CODER_INSTALL_URL,
      origin: expect.objectContaining({ executor: CODER_AGENT_NAME }),
    });

    expect(task.actions).toEqual([coderAction, coderAction]);

    await task.cancel();
  });

  it("dismisses a report that isn't a real bug", async () => {
    await connectAgents();

    coder.options.investigation = {
      ...REAL_BUG,
      realBug: false,
      rootCause: "SAVE10 takes 10% off before tax, as documented.",
    };

    const requested = stubGitHubIssues();
    const artifacts = await (await proposeEmailReport()).result();

    expect(artifactText(artifacts, "pull-request.md")).toContain(
      "found no bug",
    );

    expect(requested).toEqual([]);
    expect(coder.pullRequests()).toEqual([]);

    await expect(findEmailIncident()).resolves.toMatchObject({
      status: "dismissed",
    });
  });

  it("files an issue but opens no pull request when the root cause is uncertain", async () => {
    await connectAgents();

    coder.options.investigation = { ...REAL_BUG, confidence: "low" };

    stubGitHubIssues();

    const artifacts = await (await proposeEmailReport()).result();

    expect(artifactText(artifacts, "pull-request.md")).toBe(
      `No pull request was opened, since ${CODER_AGENT_NAME} is only low-confident about the root cause. ` +
        `The bug is tracked in ${ISSUE_URL}.`,
    );

    expect(coder.pullRequests()).toEqual([]);

    await expect(findEmailIncident()).resolves.toMatchObject({
      status: "unfixed",
      issueUrl: ISSUE_URL,
    });
  });

  it("counts a report of an open incident on its issue instead of investigating it again", async () => {
    const openIncident = await IncidentModel.create({
      principal: PRINCIPAL,
      repository: REPOSITORY,
      source: "bug_report",
      sourceKeys: ["email:<earlier@mail.example.com>"],
      title: "Coupon totals are a cent off",
      status: "fixed",
      rootCause: REAL_BUG.rootCause,
      issueUrl: ISSUE_URL,
      pullRequestUrl: "https://github.com/acme/shop/pull/8",
    });

    await connectAgents(
      createMockModel(() => ({
        duplicateOf: openIncident._id.toString(),
        reason: "Both describe the coupon rounding bug.",
      })),
    );

    const requested = stubGitHubIssues();
    const artifacts = await (await proposeEmailReport()).result();

    expect(artifactText(artifacts, "pull-request.md")).toContain(
      "https://github.com/acme/shop/pull/8 already fixes this incident",
    );

    expect(coder.onTask).not.toHaveBeenCalled();

    expect(requested).toEqual([
      expect.objectContaining({
        method: "POST",
        body: {
          body: "Another bug report matched this issue, making 2 reports so far.",
        },
      }),
    ]);

    const incident = await IncidentModel.findById(openIncident._id).lean();

    expect(incident?.sourceKeys).toContain(`email:${EMAIL.messageId}`);
    expect(incident?.occurrences).toBe(2);
  });

  it("counts a report with an open incident's stack trace on that incident, without asking the model", async () => {
    const openIncident = await IncidentModel.create({
      principal: PRINCIPAL,
      repository: REPOSITORY,
      source: "error",
      sourceKeys: ["sentry:acme/4501"],
      title: "TypeError in applyCoupon",
      status: "investigating",
      fingerprint: STACK_FINGERPRINT,
    });

    const model = createMockModel();

    await connectAgents(model);

    stubGitHubIssues();

    const artifacts = await (
      await proposeEmailReport({}, CRASH_EMAIL)
    ).result();

    expect(artifactText(artifacts, "investigation.md")).toBe(
      "This report describes an incident the factory already handles, so it wasn't investigated again.\n\n" +
        `Incident: TypeError in applyCoupon\nStatus: investigating\nReports: 2\nIncident id: ${openIncident._id.toString()}`,
    );

    expect(model.doGenerateCalls).toEqual([]);
    expect(coder.onTask).not.toHaveBeenCalled();

    await expect(
      IncidentModel.findById(openIncident._id).lean(),
    ).resolves.toMatchObject({
      occurrences: 2,
      sourceKeys: ["sentry:acme/4501", `email:${CRASH_EMAIL.messageId}`],
    });
  });

  it("asks the model about a report whose stack trace no open incident has, and files it with its fingerprint", async () => {
    await IncidentModel.create({
      principal: PRINCIPAL,
      repository: REPOSITORY,
      source: "error",
      sourceKeys: ["sentry:acme/4502"],
      title: "TypeError in applyCoupon",
      status: "investigating",
      fingerprint: "0000000000000000",
    });

    const model = createMockModel();

    await connectAgents(model);

    stubGitHubIssues();

    await (await proposeEmailReport({}, CRASH_EMAIL)).result();

    expect(model.doGenerateCalls).toHaveLength(1);
    expect(coder.investigations()).toHaveLength(1);

    await expect(
      IncidentModel.findOne({
        sourceKeys: `email:${CRASH_EMAIL.messageId}`,
      }).lean(),
    ).resolves.toMatchObject({ fingerprint: STACK_FINGERPRINT });
  });

  it("never handles the same email twice", async () => {
    await IncidentModel.create({
      principal: PRINCIPAL,
      repository: REPOSITORY,
      source: "bug_report",
      sourceKeys: [`email:${EMAIL.messageId}`],
      title: EMAIL.subject,
      status: "dismissed",
    });

    const model = createMockModel();

    await connectAgents(model);

    const requested = stubGitHubIssues();
    const artifacts = await (await proposeEmailReport()).result();

    expect(artifactText(artifacts, "investigation.md")).toContain(
      "This report was already handled",
    );

    expect(coder.onTask).not.toHaveBeenCalled();
    expect(model.doGenerateCalls).toEqual([]);
    expect(requested.filter(({ method }) => method === "POST")).toEqual([]);
  });

  it("retries a report whose earlier run failed", async () => {
    await IncidentModel.create({
      principal: PRINCIPAL,
      repository: REPOSITORY,
      source: "bug_report",
      sourceKeys: [`email:${EMAIL.messageId}`],
      title: EMAIL.subject,
      status: "failed",
      failure: "The sandbox timed out.",
    });

    await connectAgents();

    stubGitHubIssues();

    await (await proposeEmailReport()).result();

    expect(coder.pullRequests()).toHaveLength(1);

    const incident = await findEmailIncident();

    expect(incident?.status).toBe("fixed");
    expect(incident?.failure).toBeUndefined();
  });

  it("still completes when the coder agent can't open the pull request", async () => {
    await connectAgents();

    coder.options.pullRequestFailure = "Can't push to acme/shop.";

    stubGitHubIssues();

    const artifacts = await (await proposeEmailReport()).result();

    expect(artifactText(artifacts, "investigation.md")).toBe(
      INVESTIGATION_MARKDOWN,
    );

    expect(artifactText(artifacts, "pull-request.md")).toContain(
      "Can't push to acme/shop.",
    );

    await expect(findEmailIncident()).resolves.toMatchObject({
      status: "failed",
      issueUrl: ISSUE_URL,
    });
  });

  it("opens no pull request when the input turns them off", async () => {
    await connectAgents();

    stubGitHubIssues();

    const artifacts = await (
      await proposeEmailReport({ openPullRequest: false, fileIssue: false })
    ).result();

    expect(artifactText(artifacts, "pull-request.md")).toBe(
      "No pull request was opened, since the task's input turned pull requests off.",
    );

    expect(coder.pullRequests()).toEqual([]);
  });

  it("runs on the model its input chose, and has the coder agent run on it too", async () => {
    await connectAgents();

    stubGitHubIssues();

    await (await proposeEmailReport({ model: "gpt-6.2-sol" })).result();

    expect(chosenModels).toEqual(["gpt-6.2-sol"]);

    expect(coder.investigations()[0]?.input).toMatchObject({
      model: "gpt-6.2-sol",
    });

    expect(coder.pullRequests()[0]?.input).toMatchObject({
      model: "gpt-6.2-sol",
    });

    await vi.waitFor(() =>
      expect(coder.reviewMonitors()[0]?.config).toMatchObject({
        model: "gpt-6.2-sol",
        monitorCi: true,
      }),
    );
  });

  it("rejects a model whose provider has no API key", async () => {
    await connectAgents();

    await expect(
      proposeEmailReport({ model: "claude-opus-5-5" }),
    ).rejects.toThrow(
      "claude-opus-5-5 isn't available right now. Choose another model",
    );

    expect(chosenModels).toEqual([]);
  });

  it("refuses to run as a schedule", async () => {
    await connectAgents();

    await expect(
      requester.schedule(AGENT_ADDRESS, "Investigate bug reports weekly", {
        skill: INVESTIGATE_BUG_REPORT_SKILL_NAME,
        input: { repository: REPOSITORY },
        cron: { expression: "0 9 * * 1" },
      }),
    ).rejects.toThrow(TaskRejectedError);
  });
});
