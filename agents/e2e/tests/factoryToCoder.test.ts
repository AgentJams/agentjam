import {
  ACCEPTANCE_FILE,
  acceptanceSchema,
  LEDGER_FILE,
  requirementsSchema,
} from "@agentjam/lib-harness";
import type { SupportedModel } from "@agentjam/lib-models";
import { artifactText, useMemoryMongo } from "@agentjam/lib-testing";
import {
  attachment,
  create,
  type ActionRequest,
  type Agent,
  type AgentHandlers,
  type JsonObject,
} from "@agentjam/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_NAME as CODER_NAME,
  EXPLORE_REPOSITORY_SKILL_NAME,
  IMPLEMENT_CHANGE_SKILL_NAME,
  MONITOR_REVIEWS_SKILL_NAME,
  PLAN_CHANGE_SKILL_NAME,
  REVIEW_PULL_REQUEST_SKILL_NAME,
} from "../../agents/coder/src/agent/constants.js";
import { AgentServices as CoderServices } from "../../agents/coder/src/agent/services.js";
import { database as CoderDatabase } from "../../agents/coder/src/database/models.js";
import {
  ANSWER_FILE_PATH,
  PLAN_FILE_PATH,
  PULL_REQUEST_BODY_FILE_PATH,
  PULL_REQUEST_FILE_PATH,
  REVIEW_FILE_PATH,
} from "../../agents/coder/src/pi/constants.js";
import type { PlanFile } from "../../agents/coder/src/pi/types.js";
import { reviewFeedbackConfigSchema } from "../../agents/coder/src/reviews/types.js";
import { CodingSandbox } from "../../agents/coder/src/sandbox/services.js";
import type { BootOptions } from "../../agents/coder/src/sandbox/types.js";
import {
  ATTACHMENTS_DIRECTORY,
  EVIDENCE_DIRECTORY,
  LEDGER_FILE_PATH,
} from "../../agents/coder/src/task/constants.js";
import {
  BUILD_FEATURE_SKILL_NAME,
  AGENT_NAME as FACTORY_NAME,
  IMPROVE_OBSERVABILITY_SKILL_NAME,
} from "../../agents/factory/src/agent/constants.js";
import { AgentServices as FactoryServices } from "../../agents/factory/src/agent/services.js";
import { CasefileCommands } from "../../agents/factory/src/casefiles/commands.js";
import {
  ANSWER_FILE_NAME,
  PLAN_FILE_NAME,
} from "../../agents/factory/src/coder/constants.js";
import { changePlanSchema } from "../../agents/factory/src/coder/types.js";
import { database as FactoryDatabase } from "../../agents/factory/src/database/models.js";
import { PULL_REQUESTS_FILE_NAME } from "../../agents/factory/src/features/constants.js";
import { IncidentModel } from "../../agents/factory/src/incidents/models.js";
import { EVIDENCE_ARCHIVE_NAME } from "../../agents/factory/src/investigation/constants.js";
import type { Evidence } from "../../agents/factory/src/investigation/types.js";
import { OBSERVABILITY_REPORT_NAME } from "../../agents/factory/src/observability/constants.js";
import { createMockModel } from "../../agents/factory/tests/fakes.js";
import { attachmentNames, expectFits } from "./contracts.js";
import {
  addressOf,
  fakeGitHub,
  pullRequestUrl,
  RecordingRelay,
  recordProposedTasks,
  REPOSITORY,
  type Proposal,
} from "./fakes.js";
import { CoderSandboxes, zipEvidence } from "./sandboxes.js";
import type { CoderSandboxScript, PiWork } from "./types.js";

vi.mock("e2b", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Sandbox: { deleteSnapshot: vi.fn(async () => true) },
}));

vi.mock(
  "../../agents/coder/src/github/constants.js",
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    CI_START_GRACE_MS: 0,
  }),
);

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

const FACTORY = addressOf(FACTORY_NAME);

const CODER = addressOf(CODER_NAME);

const HUMAN = "alice";

// INVARIANT: not DEFAULT_MODEL, so the coder can only run on it if the factory passed its task's model on.
const TASK_MODEL: SupportedModel = "gpt-6.2-astra";

const GIFT_CARDS: PlanFile = {
  summary: "Customers redeem a gift card's balance against their order.",
  steps: [
    {
      title: "Add the gift card model",
      description: "Store codes and balances.",
      acceptance: [
        "A gift card has a unique 16-digit code",
        "A gift card's balance is stored in cents",
      ],
    },
    {
      title: "Redeem gift cards at checkout",
      description: "Subtract the balance from the order total.",
      acceptance: ["Checkout subtracts a gift card's balance from the total"],
    },
  ],
  openQuestions: [],
};

// INVARIANT: the plan made after the first step numbers its rows after every row planned before it,
// the first plan's r3 included, so the second step's one row is r4.
const REPLANNED_ROW = "r4";

const QUESTION = {
  question: "Should a gift card's leftover balance stay on the card?",
  context: "Orders are paid in one charge in src/checkout/pay.ts.",
};

const HUMAN_ANSWER = "Keep the leftover balance on the card.";

const INSTALLATION_SETTINGS_URL =
  "https://github.com/organizations/acme/settings/installations/7";

// INVARIANT: the SDK first checks whether a task waiting on access has it this long after asking.
const ACCESS_CHECK_MS = 5_000;

const ANSWER =
  "Checkout errors are raised in src/checkout/pay.ts, which logs no request id.";

const LOG_LINE = '{"level":"error","msg":"payment failed"}\n';

const UNDECIDED: Omit<Evidence, "archive"> = {
  summary: "Checkout errors rose at 05:21, and the logs carry no request id.",
  rootCause: undefined,
  hypotheses: [
    {
      id: "h1",
      statement: "The payment provider timed out.",
      status: "untested",
      query: null,
      result: "No log records a call to the provider.",
    },
  ],
  forced: false,
  reviewed: true,
};

let network: RecordingRelay;
let agents: Agent[];
let factory: Agent;
let human: Agent;
let sandboxes: CoderSandboxes;

const connectAgents = async (
  script: CoderSandboxScript,
  humanHandlers: AgentHandlers = {},
) => {
  network = new RecordingRelay();
  sandboxes = new CoderSandboxes(script);

  vi.mocked(CodingSandbox.supportsModel).mockResolvedValue(true);
  vi.mocked(CodingSandbox.boot).mockImplementation(sandboxes.boot);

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

  factory = await factoryHandle.connect(
    FactoryServices.connection(() => createMockModel()),
  );

  human = await (await create({ name: HUMAN, network })).connect(humanHandlers);

  agents = [
    human,
    factory,
    await coderHandle.connect({ skills: CoderServices.skills }),
  ];
};

const giftCardWork = ({ target }: BootOptions): PiWork => ({
  files: {
    // INVARIANT: the factory only plans on a pull request after the first step's, so a plan made on one
    // holds the steps after the first.
    [PLAN_FILE_PATH]:
      target.kind === "existing"
        ? { ...GIFT_CARDS, steps: GIFT_CARDS.steps.slice(1) }
        : GIFT_CARDS,
    [PULL_REQUEST_FILE_PATH]: { title: "Let customers pay with gift cards" },
    [PULL_REQUEST_BODY_FILE_PATH]: "Adds gift cards.",
    [REVIEW_FILE_PATH]: {
      summary: "The stack redeems gift cards at checkout.",
      comments: [],
    },
  },
});

const buildFeature = (input: JsonObject = {}) =>
  human.propose(FACTORY, "Let customers pay with gift cards at checkout", {
    skill: BUILD_FEATURE_SKILL_NAME,
    input: { repository: REPOSITORY, ...input },
    attachments: [
      attachment("Gift cards have a 16-digit code and a balance in cents.", {
        name: "spec.md",
        mimeType: "text/markdown",
      }),
    ],
  });

const askingWhilePlanning = (): CoderSandboxScript => ({
  work: (options) => ({
    ...giftCardWork(options),
    runs:
      options.job === "plan" ? [{ question: QUESTION, commitCount: 0 }] : [],
  }),
});

const askWhilePlanning = async () => {
  const build = await buildFeature({ maxPullRequests: 1 });

  expect(artifactText(await build.result(), PULL_REQUESTS_FILE_NAME)).toContain(
    pullRequestUrl(8),
  );

  const [question, ...others] = network
    .deliveriesTo(FACTORY)
    .filter(({ type }) => type === "message");

  const [plan] = proposalsFor(PLAN_CHANGE_SKILL_NAME);

  expect(others).toEqual([]);

  expect(question).toMatchObject({
    from: CODER,
    text: expect.stringContaining(QUESTION.question),
  });

  return {
    question: question!,
    prompt: sandboxes.of(plan!).code.mock.calls[1]?.[0].prompt,
  };
};

const proposalsFor = (skill: string) =>
  network.proposalsTo(CODER).filter((proposal) => proposal.skill === skill);

const expectHandedOver = async (proposal: Proposal, model: SupportedModel) => {
  await expectFits(proposal, CoderServices.profile(), model);

  const holding = sandboxes.holding(proposal);

  expect(holding.length, `${proposal.skill}'s sandboxes`).toBeGreaterThan(0);

  for (const { files, options } of holding) {
    expect(options.model, `${proposal.skill}'s model`).toBe(model);

    for (const name of attachmentNames(proposal)) {
      expect([...files.keys()]).toContain(`${ATTACHMENTS_DIRECTORY}/${name}`);
    }
  }
};

const ledgerIds = (proposal: Proposal) =>
  sandboxes.holding(proposal).map((sandbox) => {
    const ids = (path: string) =>
      requirementsSchema
        .parse(JSON.parse(sandbox.text(path) ?? "{}"))
        .rows.map(({ id }) => id);

    const sent = ids(`${ATTACHMENTS_DIRECTORY}/${LEDGER_FILE}`);

    expect(ids(LEDGER_FILE_PATH)).toEqual(sent);

    return sent;
  });

const deliveredText = async (
  taskOf: ReturnType<typeof recordProposedTasks>,
  proposal: Proposal | undefined,
  name: string,
) => artifactText(await taskOf(proposal!).result(), name);

useMemoryMongo(FactoryDatabase, { clearAfterEach: true });
useMemoryMongo(CoderDatabase, { clearAfterEach: true });

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(agents.map((agent) => agent.close()));
});

describe("The factory agent's coder tasks", () => {
  it("builds a feature as a stack the coder plans, opens, reviews and repairs, each request fitting the coder's skill", async () => {
    let reviews = 0;

    const github = fakeGitHub();

    await connectAgents({
      work: (options) => ({
        ...giftCardWork(options),
        unmet:
          options.job === "review" && ++reviews === 1 ? [REPLANNED_ROW] : [],
      }),
    });

    const taskOf = recordProposedTasks(factory);

    const build = await buildFeature({
      baseBranch: "main",
      draft: true,
      model: TASK_MODEL,
    });

    const report = artifactText(await build.result(), PULL_REQUESTS_FILE_NAME);

    expect(network.proposalsTo(CODER).map(({ skill }) => skill)).toEqual([
      PLAN_CHANGE_SKILL_NAME,
      IMPLEMENT_CHANGE_SKILL_NAME,
      PLAN_CHANGE_SKILL_NAME,
      IMPLEMENT_CHANGE_SKILL_NAME,
      REVIEW_PULL_REQUEST_SKILL_NAME,
      IMPLEMENT_CHANGE_SKILL_NAME,
      REVIEW_PULL_REQUEST_SKILL_NAME,
    ]);

    const [plan, replan] = proposalsFor(PLAN_CHANGE_SKILL_NAME);
    const [first, second, repair] = proposalsFor(IMPLEMENT_CHANGE_SKILL_NAME);
    const reviewProposals = proposalsFor(REVIEW_PULL_REQUEST_SKILL_NAME);

    expect(plan?.input).toEqual({
      repository: REPOSITORY,
      baseBranch: "main",
      model: TASK_MODEL,
    });

    expect(replan?.input).toEqual({
      repository: REPOSITORY,
      pullRequest: 8,
      model: TASK_MODEL,
    });

    expect(first?.input).toEqual({
      repository: REPOSITORY,
      baseBranch: "main",
      draft: true,
      monitorCi: true,
      model: TASK_MODEL,
    });

    expect(second?.input).toEqual({
      repository: REPOSITORY,
      stackOn: 8,
      draft: true,
      monitorCi: true,
      model: TASK_MODEL,
    });

    expect(repair?.input).toEqual({
      repository: REPOSITORY,
      pullRequest: 9,
      monitorCi: true,
      model: TASK_MODEL,
    });

    expect(reviewProposals.map(({ input }) => input)).toEqual([
      { repository: REPOSITORY, pullRequest: 9, model: TASK_MODEL },
      { repository: REPOSITORY, pullRequest: 9, model: TASK_MODEL },
    ]);

    for (const proposal of [plan, replan, first, second, repair]) {
      await expectHandedOver(proposal!, TASK_MODEL);
    }

    for (const proposal of reviewProposals) {
      await expectHandedOver(proposal, TASK_MODEL);
    }

    await vi.waitFor(() =>
      expect(network.scheduleStartsTo(CODER)).toHaveLength(2),
    );

    const subscriptions = network.scheduleStartsTo(CODER);

    expect(subscriptions.map(({ scheduleId }) => scheduleId)).toEqual([
      `${first?.id}:subscription`,
      `${second?.id}:subscription`,
    ]);

    expect(
      subscriptions.map(({ skill, trigger, config }) => ({
        skill,
        trigger,
        config: reviewFeedbackConfigSchema.parse(config),
      })),
    ).toMatchObject([
      {
        skill: MONITOR_REVIEWS_SKILL_NAME,
        config: { repository: REPOSITORY, pullRequest: 8, model: TASK_MODEL },
      },
      {
        skill: MONITOR_REVIEWS_SKILL_NAME,
        config: { repository: REPOSITORY, pullRequest: 9, model: TASK_MODEL },
      },
    ]);

    expect(ledgerIds(first!)).toEqual([["r1", "r2"]]);
    expect(ledgerIds(second!)).toEqual([[REPLANNED_ROW]]);
    expect(ledgerIds(repair!)).toEqual([[REPLANNED_ROW]]);

    expect(ledgerIds(reviewProposals[0]!)).toEqual([
      ["r1", "r2", REPLANNED_ROW],
      ["r1", "r2", REPLANNED_ROW],
    ]);

    expect(sandboxes.of(second!).options.target).toMatchObject({
      kind: "new",
      stackedOn: { number: 8 },
    });

    expect(sandboxes.of(repair!).options.target).toMatchObject({
      kind: "existing",
      pullRequest: { number: 9 },
    });

    expect(
      github
        .filter(
          ({ method, path }) =>
            method === "POST" && path === `/repos/${REPOSITORY}/pulls`,
        )
        .map(({ body }) => body),
    ).toEqual([
      expect.objectContaining({ base: "main", draft: true }),
      expect.objectContaining({ base: "agentjam/pull-8", draft: true }),
    ]);

    expect(
      changePlanSchema.parse(
        JSON.parse(await deliveredText(taskOf, plan, PLAN_FILE_NAME)),
      ),
    ).toEqual(GIFT_CARDS);

    const judged = await Promise.all(
      reviewProposals.map(async (review) =>
        acceptanceSchema.parse(
          JSON.parse(await deliveredText(taskOf, review, ACCEPTANCE_FILE)),
        ),
      ),
    );

    expect(
      judged.map(({ rows }) =>
        rows.filter(({ met }) => !met).map(({ id }) => id),
      ),
    ).toEqual([[REPLANNED_ROW], []]);

    expect(await deliveredText(taskOf, first, "pull-request.md")).toContain(
      pullRequestUrl(8),
    );

    expect(await deliveredText(taskOf, second, "pull-request.md")).toContain(
      pullRequestUrl(9),
    );

    expect(await deliveredText(taskOf, repair, "pull-request.md")).toContain(
      pullRequestUrl(9),
    );

    expect(report).toContain(pullRequestUrl(8));
    expect(report).toContain(pullRequestUrl(9));
    expect(report).toContain("found all 3 acceptance rows met");
  });

  it("passes the coder's question up to the factory's requester, and the coder goes on with their answer", async () => {
    const asked: string[] = [];

    fakeGitHub();

    await connectAgents(askingWhilePlanning(), {
      onMessage: ({ text }) => {
        asked.push(text);

        return HUMAN_ANSWER;
      },
    });

    const { prompt } = await askWhilePlanning();

    expect(asked).toEqual([expect.stringContaining(QUESTION.question)]);
    expect(prompt).toContain(HUMAN_ANSWER);
  });

  it("goes on with the coder's own assumption when the factory's requester takes no messages", async () => {
    fakeGitHub();

    await connectAgents(askingWhilePlanning());

    const { question, prompt } = await askWhilePlanning();

    expect(network.deliveriesTo(CODER)).toContainEqual(
      expect.objectContaining({
        type: "error",
        replyTo: question.id,
        failure: { code: "messages_not_accepted", agent: HUMAN },
      }),
    );

    expect(prompt).toContain("Go on with the assumption you think is safest");
  });

  it("asks the factory's requester for repository access through their action handler, though they take no messages, then goes on once it's granted", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout"] });
    const requests: ActionRequest[] = [];
    let installed = false;

    fakeGitHub({
      [`GET /repos/${REPOSITORY}`]: () =>
        installed
          ? {
              id: 42,
              full_name: REPOSITORY,
              default_branch: "main",
              permissions: { push: true },
            }
          : undefined,
      "GET /user/installations": () => ({
        total_count: 1,
        installations: [
          { account: { login: "acme" }, html_url: INSTALLATION_SETTINGS_URL },
        ],
      }),
    });

    await connectAgents(
      { work: giftCardWork },
      {
        onActionRequired: (request) => {
          requests.push(request);
        },
      },
    );

    const build = await buildFeature({ maxPullRequests: 1 });

    await vi.waitFor(() => expect(requests).toHaveLength(1));
    installed = true;
    await vi.advanceTimersByTimeAsync(ACCESS_CHECK_MS);

    expect(
      artifactText(await build.result(), PULL_REQUESTS_FILE_NAME),
    ).toContain(pullRequestUrl(8));

    expect(requests).toEqual([
      {
        peer: FACTORY,
        proposalId: build.id,
        actions: [
          expect.objectContaining({
            kind: "oauth",
            provider: "github-app",
            url: INSTALLATION_SETTINGS_URL,
            reason: expect.stringContaining(`under "Repository access"`),
            origin: expect.objectContaining({ executor: CODER }),
          }),
        ],
      },
    ]);

    expect(
      network.deliveriesTo(HUMAN).filter(({ type }) => type === "message"),
    ).toEqual([]);
  });

  it("has the coder explore where an undecided incident runs and then instrument it, with its evidence unpacked for both", async () => {
    fakeGitHub();

    await connectAgents({
      work: (options) => ({
        files: {
          ...giftCardWork(options).files,
          [ANSWER_FILE_PATH]: ANSWER,
        },
      }),
    });

    const incident = await IncidentModel.create({
      principal: `guest:${HUMAN}`,
      repository: REPOSITORY,
      source: "alert",
      sourceKeys: ["datadog:monitor:77"],
      title: "Checkout error rate is high",
      status: "unfixed",
    });

    await CasefileCommands.save(incident._id, incident.principal, {
      ...UNDECIDED,
      archive: await zipEvidence({ "logs/checkout-errors.jsonl": LOG_LINE }),
    });

    const taskOf = recordProposedTasks(factory);

    const improve = await human.propose(FACTORY, "Improve what we observe", {
      skill: IMPROVE_OBSERVABILITY_SKILL_NAME,
      input: { repository: REPOSITORY, baseBranch: "main", model: TASK_MODEL },
    });

    const artifacts = await improve.result();

    const [explore, instrument] = network
      .proposalsTo(CODER)
      .filter(({ trigger }) => trigger === undefined);

    expect([explore?.skill, instrument?.skill]).toEqual([
      EXPLORE_REPOSITORY_SKILL_NAME,
      IMPLEMENT_CHANGE_SKILL_NAME,
    ]);

    for (const proposal of [explore!, instrument!]) {
      await expectHandedOver(proposal, TASK_MODEL);

      expect(attachmentNames(proposal)).toEqual([EVIDENCE_ARCHIVE_NAME]);

      expect(
        sandboxes
          .of(proposal)
          .text(`${EVIDENCE_DIRECTORY}/logs/checkout-errors.jsonl`),
      ).toBe(LOG_LINE);
    }

    expect(await deliveredText(taskOf, explore, ANSWER_FILE_NAME)).toContain(
      ANSWER,
    );

    expect(artifactText(artifacts, OBSERVABILITY_REPORT_NAME)).toContain(
      ANSWER,
    );

    expect(artifactText(artifacts, "pull-request.md")).toBe(
      await deliveredText(taskOf, instrument, "pull-request.md"),
    );
  });
});
