import { DEFAULT_MODEL, type SupportedModel } from "@agentjam/lib-models";
import { stubSandbox } from "@agentjam/lib-testing";
import {
  create,
  type Agent,
  type Artifact,
  type JsonObject,
  type OutgoingTask,
} from "@agentjam/sdk";
import { MockLanguageModelV4 } from "ai/test";
import { MongoMemoryServer } from "mongodb-memory-server";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  AGENT_NAME as CODER_NAME,
  IMPLEMENT_CHANGE_SKILL_NAME,
  INVESTIGATE_SKILL_NAME,
  MONITOR_REVIEWS_SKILL_NAME,
} from "../../agents/coder/src/agent/constants.js";
import { AgentServices as CoderServices } from "../../agents/coder/src/agent/services.js";
import { database as CoderDatabase } from "../../agents/coder/src/database/models.js";
import { sessionId } from "../../agents/coder/src/pi/utils.js";
import { REVIEW_FEEDBACK_TRIGGER_NAME } from "../../agents/coder/src/reviews/constants.js";
import { ReviewWatchModel } from "../../agents/coder/src/reviews/models.js";
import { reviewFeedbackConfigSchema } from "../../agents/coder/src/reviews/types.js";
import { CodingSandbox } from "../../agents/coder/src/sandbox/services.js";
import { RepoSnapshotModel } from "../../agents/coder/src/snapshots/models.js";
import {
  ATTACHMENTS_DIRECTORY,
  EVIDENCE_ATTACHMENT_NAME,
  EVIDENCE_DIRECTORY,
} from "../../agents/coder/src/task/constants.js";
import {
  AGENT_NAME as FACTORY_NAME,
  INVESTIGATE_BUG_REPORT_SKILL_NAME,
  SEARCH_SPLUNK_LOGS_SKILL_NAME,
} from "../../agents/factory/src/agent/constants.js";
import { AgentServices as FactoryServices } from "../../agents/factory/src/agent/services.js";
import { investigationSchema } from "../../agents/factory/src/coder/types.js";
import { database as FactoryDatabase } from "../../agents/factory/src/database/models.js";
import { IncidentModel } from "../../agents/factory/src/incidents/models.js";
import { EVIDENCE_ARCHIVE_NAME } from "../../agents/factory/src/investigation/constants.js";
import { SPLUNK_SEARCH_PATH } from "../../agents/factory/src/logs/constants.js";
import { WORKSPACE_LAYOUT } from "../../agents/factory/src/sandbox/constants.js";
import {
  artifactText,
  createMockModel,
  EVIDENCE_QUERY_OUTPUT,
  fakeFetch,
  fixture,
  investigatorModel,
  SUPPORTED_HYPOTHESIS,
  toolCallStep,
} from "../../agents/factory/tests/fakes.js";
import {
  CATEGORIZE_EMAILS_SKILL,
  AGENT_NAME as MAIL_NAME,
} from "../../agents/mail/src/agent/constants.js";
import { AgentServices as MailServices } from "../../agents/mail/src/agent/services.js";
import { AutoDraftCoordinator } from "../../agents/mail/src/autoDraft/coordinator.js";
import {
  EmailClaimModel,
  MailboxWatchModel,
} from "../../agents/mail/src/autoDraft/models.js";
import { database as MailDatabase } from "../../agents/mail/src/database/models.js";
import { EMAIL_RECEIVED_TRIGGER_NAME } from "../../agents/mail/src/events/constants.js";
import { gmailServer } from "../../agents/mail/tests/fakes.js";
import { attachmentNames, expectFits } from "./contracts.js";
import {
  addressOf,
  BUG_REPORT,
  CATEGORIES,
  fakeGitHub,
  FEATURE_REQUEST,
  fixingCouponBug,
  gmail,
  GRAPHQL_PATH,
  INVESTIGATION,
  ISSUE_URL,
  PULL_REQUEST_NUMBER,
  PULL_REQUEST_URL,
  RecordingRelay,
  recordProposedTasks,
  REPOSITORY,
  type GitHubRequest,
} from "./fakes.js";
import { CoderSandboxes, packsRealEvidence } from "./sandboxes.js";
import type { FactoryNetworkOptions } from "./types.js";

vi.mock("ioredis", async () => ({
  Redis: (await import("../../agents/mail/tests/fakes.js")).OfflineRedis,
}));

vi.mock("@ai-sdk/openai", async () => {
  const { classifierModel } = await import("./fakes.js");

  return { openai: { decisionModel: () => classifierModel } };
});

vi.mock("e2b", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Sandbox: { deleteSnapshot: vi.fn(async () => true) },
}));

vi.mock("../../agents/mail/src/connections/constants.js", async () => ({
  emailConnection: (await import("../../agents/mail/tests/fakes.js"))
    .fakeEmailConnection,
}));

vi.mock(
  "../../agents/mail/src/autoDraft/constants.js",
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    WATCH_POLL_INTERVAL_MS: 50,
  }),
);

vi.mock(
  "../../agents/coder/src/github/constants.js",
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    CI_START_GRACE_MS: 0,
  }),
);

vi.mock("../../agents/mail/src/mail/commands.js", async () => {
  const { fakeMailAdapter, fakeGmailSource } = await import("./fakes.js");

  return {
    createMailAdapter: fakeMailAdapter,
    createMailboxSource: fakeGmailSource,
  };
});

vi.mock(
  "../../agents/factory/src/connections/constants.js",
  async (importOriginal) => {
    const { fakeOAuth } = await import("./fakes.js");

    return {
      ...(await importOriginal<object>()),
      githubOAuth: fakeOAuth("github"),
      atlassianOAuth: fakeOAuth("atlassian"),
      sentryOAuth: fakeOAuth("sentry"),
      pagerDutyOAuth: fakeOAuth("pagerduty"),
    };
  },
);

vi.mock("../../agents/coder/src/connections/constants.js", async () => ({
  githubOAuth: (await import("./fakes.js")).fakeOAuth("github-app"),
}));

vi.mock("../../agents/coder/src/sandbox/services.js", () => ({
  CodingSandbox: {
    supportsModel: vi.fn(),
    boot: vi.fn(),
    reconnect: vi.fn(),
  },
}));

const MAIL = addressOf(MAIL_NAME);

const FACTORY = addressOf(FACTORY_NAME);

const CODER = addressOf(CODER_NAME);

const HUMAN = "alice";

const PRINCIPAL = `guest:${HUMAN}`;

// INVARIANT: neither DEFAULT_MODEL nor on its provider, so the coder can only run on it if the
// factory passed its task's model on.
const INVESTIGATION_MODEL: SupportedModel = "claude-sonnet-5-5";

const SPLUNK_LOG_LINE = "payment provider timed out after 30000ms";

const SPLUNK_SEARCH = {
  provider: "splunk",
  name: "Checkout errors",
  query: "error",
  from: "2026-11-18T05:00:00.000Z",
  to: "2026-11-18T06:00:00.000Z",
};

let mongo: MongoMemoryServer;
let network: RecordingRelay;
let agents: Agent[];
let factory: Agent;
let human: Agent;
let github: GitHubRequest[];
let sandboxes: CoderSandboxes;

const connectAgents = async ({
  factoryModel = createMockModel(),
  ...relayOptions
}: FactoryNetworkOptions = {}) => {
  network = new RecordingRelay(relayOptions);

  const mailHandle = await create({
    name: MAIL,
    network,
    ...MailServices.profile(),
  });

  const factoryHandle = await create({
    name: FACTORY,
    network,
    ...FactoryServices.profile(),
  });

  const coderHandle = await create({
    name: CODER,
    network,
    ...CoderServices.profile(),
  });

  const mail = await mailHandle.connect(
    MailServices.connection(new MockLanguageModelV4()),
  );

  factory = await factoryHandle.connect(
    FactoryServices.connection(() => factoryModel),
  );

  agents = [
    mail,
    factory,
    await coderHandle.connect({ skills: CoderServices.skills }),
  ];

  human = await (await create({ name: HUMAN, network })).connect();

  AutoDraftCoordinator.start(
    (event) => mail.dispatch(event),
    new MockLanguageModelV4(),
  );
};

const scheduleCategorizing = () =>
  human.schedule(MAIL, "Categorize my new emails", {
    skill: CATEGORIZE_EMAILS_SKILL,
    input: { categories: CATEGORIES },
    trigger: { name: EMAIL_RECEIVED_TRIGGER_NAME, config: {} },
  });

const waitForMailboxWatch = () =>
  vi.waitFor(async () =>
    expect((await MailboxWatchModel.findOne().lean())?.cursor).toBeTruthy(),
  );

const takeRuns = async (runs: AsyncIterator<OutgoingTask>, count: number) => {
  const taken: OutgoingTask[] = [];

  while (taken.length < count) {
    const { value } = await runs.next();

    taken.push(value);
  }

  return taken;
};

const runOf = (runs: OutgoingTask[], messageId: string) => {
  const run = runs.find(({ event }) => event?.id === messageId);

  if (run === undefined) {
    throw new Error(`Expected a run for the email ${messageId}`);
  }

  return run;
};

const artifactNamesTo = (agent: string) =>
  network
    .deliveriesTo(agent)
    .flatMap((envelope) =>
      envelope.type === "task.artifact" && envelope.name !== undefined
        ? [envelope.name]
        : [],
    );

const isLabeledBug = async (run: OutgoingTask) => {
  const labels = (await run.getOutput())?.labels;

  return Array.isArray(labels) && labels.includes("Bug");
};

const investigateByFactory = async (
  run: OutgoingTask,
  input: JsonObject = {},
) => {
  const email = (await run.result()).find(
    (artifact) => artifact.type === "file" && artifact.name === "email.json",
  );

  if (email?.type !== "file") throw new Error("Expected an email.json file");

  const investigation = await human.propose(
    FACTORY,
    "Investigate the attached bug report",
    {
      skill: INVESTIGATE_BUG_REPORT_SKILL_NAME,
      input: { repository: REPOSITORY, ...input },
      attachments: [email],
    },
  );

  const artifacts: Artifact[] = await investigation.result();

  return { investigation, artifacts };
};

const reportBugByEmail = async (input: JsonObject = {}) => {
  const schedule = await scheduleCategorizing();
  const runs = schedule.runs()[Symbol.asyncIterator]();

  await waitForMailboxWatch();
  await gmailServer.deliver(FEATURE_REQUEST);
  await gmailServer.deliver(BUG_REPORT);

  const completed = await takeRuns(runs, 2);

  await Promise.all(completed.map((run) => run.result()));
  await runs.return?.();

  const bugRun = runOf(completed, BUG_REPORT.messageId);
  const featureRun = runOf(completed, FEATURE_REQUEST.messageId);

  expect(await isLabeledBug(bugRun)).toBe(true);
  expect(await isLabeledBug(featureRun)).toBe(false);

  return {
    schedule,
    bugRun,
    featureRun,
    ...(await investigateByFactory(bugRun, input)),
  };
};

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();

  await MailDatabase.connect(mongo.getUri("mail"));
  await gmailServer.start();
  await FactoryDatabase.connect(mongo.getUri("factory"));
  await CoderDatabase.connect(mongo.getUri("coder"));
});

afterAll(async () => {
  await gmailServer.stop();
  await MailDatabase.disconnect();
  await FactoryDatabase.disconnect();
  await CoderDatabase.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await Promise.all([
    MailboxWatchModel.deleteMany({}),
    EmailClaimModel.deleteMany({}),
    IncidentModel.deleteMany({}),
    RepoSnapshotModel.deleteMany({}),
    ReviewWatchModel.deleteMany({}),
  ]);

  gmailServer.reset();
  github = fakeGitHub();
  sandboxes = new CoderSandboxes(fixingCouponBug());

  vi.mocked(CodingSandbox.supportsModel).mockResolvedValue(true);
  vi.mocked(CodingSandbox.boot).mockImplementation(sandboxes.boot);
});

afterEach(async () => {
  await AutoDraftCoordinator.shutdown();
  await human.close();
  await Promise.all(agents.map((agent) => agent.close()));
});

describe("A bug reported by email", () => {
  it("is fixed by the factory and coder once the email labeled Bug is handed over", async () => {
    await connectAgents();

    const { schedule, investigation, artifacts, bugRun, featureRun } =
      await reportBugByEmail();

    expect(gmail.labelMessage).toHaveBeenCalledWith(BUG_REPORT.messageId, [
      "Bug",
    ]);

    expect(gmail.labelMessage).toHaveBeenCalledWith(FEATURE_REQUEST.messageId, [
      "Feature request",
    ]);

    expect(network.proposalsTo(FACTORY)).toEqual([
      expect.objectContaining({
        from: HUMAN,
        id: investigation.id,
        skill: INVESTIGATE_BUG_REPORT_SKILL_NAME,
        input: { repository: REPOSITORY },
        principal: PRINCIPAL,
        attachments: [expect.objectContaining({ name: "email.json" })],
      }),
    ]);

    const coderParent = {
      kind: "task",
      requester: HUMAN,
      id: investigation.id,
    };

    const [investigate, implementChange] = network.proposalsTo(CODER);

    expect(network.proposalsTo(CODER)).toHaveLength(2);

    expect(investigate).toMatchObject({
      from: FACTORY,
      skill: INVESTIGATE_SKILL_NAME,
      input: { repository: REPOSITORY, model: DEFAULT_MODEL },
      parent: coderParent,
      principal: PRINCIPAL,
    });

    expect(investigate?.text).toContain(BUG_REPORT.text);

    expect(implementChange).toMatchObject({
      from: FACTORY,
      skill: IMPLEMENT_CHANGE_SKILL_NAME,
      input: {
        repository: REPOSITORY,
        model: DEFAULT_MODEL,
        linkIssue: { url: ISSUE_URL, closes: true },
        continueFrom: investigate?.id,
        monitorCi: true,
      },
      parent: coderParent,
      principal: PRINCIPAL,
    });

    await vi.waitFor(() =>
      expect(network.scheduleStartsTo(CODER)).toEqual([
        expect.objectContaining({
          from: FACTORY,
          scheduleId: `${implementChange?.id}:subscription`,
          skill: MONITOR_REVIEWS_SKILL_NAME,
          trigger: REVIEW_FEEDBACK_TRIGGER_NAME,
          config: expect.objectContaining({
            repository: REPOSITORY,
            pullRequest: PULL_REQUEST_NUMBER,
            model: DEFAULT_MODEL,
            monitorCi: true,
          }),
          principal: PRINCIPAL,
        }),
      ]),
    );

    for (const proposal of [investigate!, implementChange!]) {
      await expectFits(proposal, CoderServices.profile(), DEFAULT_MODEL);
    }

    expect(artifactNamesTo(FACTORY)).toContain("investigation.json");

    expect(github).toContainEqual({
      method: "POST",
      path: `/repos/${REPOSITORY}/issues`,
      body: {
        title: BUG_REPORT.subject,
        body: expect.stringContaining(INVESTIGATION.rootCause),
      },
    });

    expect(github).toContainEqual({
      method: "POST",
      path: `/repos/${REPOSITORY}/pulls`,
      body: expect.objectContaining({
        title: "Round coupon totals",
        body: expect.stringContaining(`Closes ${REPOSITORY}#41`),
      }),
    });

    expect(artifactText(artifacts, "investigation.md")).toContain(
      INVESTIGATION.rootCause,
    );

    expect(artifactText(artifacts, "pull-request.md")).toContain(
      PULL_REQUEST_URL,
    );

    expect(
      network.deliveriesTo(MAIL).filter(({ type }) => type === "task.recur"),
    ).toEqual([
      expect.objectContaining({ principal: PRINCIPAL }),
      expect.objectContaining({ principal: PRINCIPAL }),
    ]);

    await vi.waitFor(() =>
      expect(network.collectsFrom(HUMAN)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            to: MAIL,
            scheduleId: schedule.id,
            taskId: bugRun.id,
          }),
          expect.objectContaining({
            to: MAIL,
            scheduleId: schedule.id,
            taskId: featureRun.id,
          }),
        ]),
      ),
    );

    await expect(
      IncidentModel.findOne({
        sourceKeys: `email:${BUG_REPORT.messageId}`,
      }).lean(),
    ).resolves.toMatchObject({
      principal: PRINCIPAL,
      status: "fixed",
      issueUrl: ISSUE_URL,
      pullRequestUrl: PULL_REQUEST_URL,
    });

    await schedule.end();
  });

  it("is handled once when the same email arrives for another schedule", async () => {
    await connectAgents();

    const first = await reportBugByEmail();
    const second = await scheduleCategorizing();
    const runs = second.runs()[Symbol.asyncIterator]();

    await gmailServer.deliver(BUG_REPORT);

    const { value: repeat } = await runs.next();
    const { artifacts } = await investigateByFactory(repeat);

    expect(artifactText(artifacts, "investigation.md")).toContain(
      "This report was already handled",
    );

    expect(artifactText(artifacts, "pull-request.md")).toBe(
      `No new pull request was opened, since ${PULL_REQUEST_URL} already fixes this incident.`,
    );

    expect(network.proposalsTo(FACTORY)).toHaveLength(2);
    expect(network.proposalsTo(CODER)).toHaveLength(2);

    await vi.waitFor(() =>
      expect(network.scheduleStartsTo(CODER)).toHaveLength(1),
    );

    expect(
      github
        .filter(
          ({ method, path }) => method === "POST" && path !== GRAPHQL_PATH,
        )
        .map(({ path }) => path),
    ).toEqual([`/repos/${REPOSITORY}/issues`, `/repos/${REPOSITORY}/pulls`]);

    await expect(
      IncidentModel.countDocuments({
        sourceKeys: `email:${BUG_REPORT.messageId}`,
      }),
    ).resolves.toBe(1);

    await first.schedule.end();
    await second.end();
  });

  it("hands the coder the evidence the factory pulled from the logs, and fixes it in the coder's investigation's session", async () => {
    vi.stubEnv("E2B_API_KEY", "e2b-test-key");
    vi.stubEnv("ANTHROPIC_API_KEY", "test-anthropic-key");

    const evidenceSandbox = stubSandbox();

    const splunk = fakeFetch([
      {
        method: "POST",
        path: SPLUNK_SEARCH_PATH,
        body: fixture("splunk-oneshot"),
      },
    ]);

    evidenceSandbox.on(/^obs correlate/, () => ({
      output: EVIDENCE_QUERY_OUTPUT,
    }));

    packsRealEvidence(evidenceSandbox);

    await connectAgents({
      secrets: { splunk: { fetch: (request) => splunk.fetch(request) } },
      factoryModel: investigatorModel([
        toolCallStep("searchLogs", SPLUNK_SEARCH),
      ]),
    });

    const taskOf = recordProposedTasks(factory);

    const { schedule, artifacts } = await reportBugByEmail({
      logs: { provider: "splunk", index: "main" },
      model: INVESTIGATION_MODEL,
    });

    const [investigate, implementChange] = network.proposalsTo(CODER);

    const searchLogs = network
      .proposalsTo(FACTORY)
      .find(({ skill }) => skill === SEARCH_SPLUNK_LOGS_SKILL_NAME);

    const archive = evidenceSandbox.files.get(
      `${WORKSPACE_LAYOUT.project}/${EVIDENCE_ARCHIVE_NAME}`,
    );

    expect(splunk.requests).toHaveLength(1);
    expect(searchLogs).toMatchObject({ from: FACTORY, principal: PRINCIPAL });

    await expectFits(searchLogs!, FactoryServices.profile(), undefined);

    for (const proposal of [investigate!, implementChange!]) {
      await expectFits(proposal, CoderServices.profile(), INVESTIGATION_MODEL);
    }

    await vi.waitFor(() =>
      expect(network.scheduleStartsTo(CODER)).toHaveLength(1),
    );

    const [subscription] = network.scheduleStartsTo(CODER);

    expect(
      reviewFeedbackConfigSchema.parse(subscription?.config),
    ).toMatchObject({
      model: INVESTIGATION_MODEL,
      monitorCi: true,
    });

    for (const proposal of [investigate!, implementChange!]) {
      const { files, text } = sandboxes.of(proposal);

      expect(attachmentNames(proposal)).toEqual([EVIDENCE_ATTACHMENT_NAME]);
      expect(proposal.text).toContain(`${EVIDENCE_DIRECTORY}/`);

      expect(
        files.get(`${ATTACHMENTS_DIRECTORY}/${EVIDENCE_ATTACHMENT_NAME}`),
      ).toEqual(archive);

      expect(
        text(`${EVIDENCE_DIRECTORY}/logs/checkout-errors.jsonl`),
      ).toContain(SPLUNK_LOG_LINE);

      expect(text(`${EVIDENCE_DIRECTORY}/hypotheses.json`)).toContain(
        SUPPORTED_HYPOTHESIS.statement,
      );

      expect(text(`${EVIDENCE_DIRECTORY}/UNPACKED.md`)).toBeUndefined();
      expect(sandboxes.of(proposal).options.model).toBe(INVESTIGATION_MODEL);
    }

    const investigated = sandboxes.of(investigate!);
    const fixing = sandboxes.of(implementChange!);

    expect(investigated.options).toMatchObject({
      snapshotId: undefined,
      session: { id: sessionId(investigate!.id), forkFrom: undefined },
    });

    expect(fixing.options).toMatchObject({
      snapshotId: investigated.snapshots[0],
      session: {
        id: sessionId(implementChange!.id),
        forkFrom: sessionId(investigate!.id),
      },
    });

    expect(fixing.code.mock.calls[0]?.[0].prompt).toContain(
      "The conversation so far is your work on this repository for an earlier task",
    );

    const investigation = artifactText(
      await taskOf(investigate!).result(),
      "investigation.json",
    );

    const coderReport = artifactText(
      await taskOf(implementChange!).result(),
      "pull-request.md",
    );

    expect(investigationSchema.parse(JSON.parse(investigation))).toEqual(
      INVESTIGATION,
    );

    expect(coderReport).toContain(PULL_REQUEST_URL);

    expect(coderReport).not.toContain(
      "Started without the earlier conversation",
    );

    expect(artifactText(artifacts, "pull-request.md")).toBe(coderReport);

    await schedule.end();
  });
});
