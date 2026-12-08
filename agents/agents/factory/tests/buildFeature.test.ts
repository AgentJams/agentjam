import { DEFAULT_MODEL } from "@agentjam/lib-models";
import { useMemoryMongo } from "@agentjam/lib-testing";
import {
  attachment,
  create,
  MemoryRelay,
  TaskRejectedError,
  type Agent,
  type IncomingTask,
} from "@agentjam/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_ADDRESS,
  BUILD_FEATURE_SKILL_NAME,
} from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import {
  CODER_AGENT_NAME,
  MONITOR_REVIEWS_SKILL_NAME,
  REVIEW_FEEDBACK_TRIGGER_NAME,
} from "../src/coder/constants.js";
import { CoderServices } from "../src/coder/services.js";
import type { ChangePlan } from "../src/coder/types.js";
import { database } from "../src/database/models.js";
import { FeatureBuildModel, FeatureStep } from "../src/features/models.js";
import { coderTaskKey, planSteps } from "../src/features/utils.js";
import {
  artifactText,
  createAccount,
  createFakeCoder,
  createMockModel,
  PLAN_MARKDOWN,
  sentLedger,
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

const REQUEST = "Let customers pay with gift cards at checkout";

const SPEC = "Gift cards have a 16-digit code and a balance in cents.";

const PLAN: ChangePlan = {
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
      acceptance: [
        "Checkout subtracts a gift card's balance from the total",
        "A gift card can't be redeemed past its balance",
      ],
    },
    {
      title: "Show gift cards on the receipt",
      description: "List the redeemed card.",
      acceptance: ["The receipt lists the redeemed gift card"],
    },
  ],
  openQuestions: ["Whether a gift card can be split across orders"],
};

let agents: Agent[];
let requester: Agent;
let coder: ReturnType<typeof createFakeCoder>;
let connectFactory: () => Promise<Agent>;

const pullRequestNumber = (task: IncomingTask) =>
  plannedFrom(task) ?? 20 + coder.pullRequests().indexOf(task) + 1;

const plannedFrom = ({ input }: IncomingTask) =>
  (input as { pullRequest?: number }).pullRequest;

const ledgerIds = async (task: IncomingTask | undefined) =>
  (await sentLedger(task!))?.map(({ id }) => id);

const connectAgents = async (
  beforeTask: (task: IncomingTask) => Promise<void> = async () => {},
) => {
  const network = new MemoryRelay();
  const model = createMockModel();

  coder = createFakeCoder(createAccount("github"));

  coder.options.pullRequestReport = (task) =>
    `Opened https://github.com/acme/shop/pull/${pullRequestNumber(task)}`;

  // INVARIANT: pull requests are numbered from 21 in the order they open, so the plan made on
  // pull request 21 holds the steps after the first, and so on.
  coder.options.plan = (task) => ({
    ...PLAN,
    steps: PLAN.steps.slice((plannedFrom(task) ?? 20) - 20),
  });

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

  connectFactory = async () => {
    const factory = await factoryHandle.connect({
      ...AgentServices.connection(() => model),
      onTaskStarted: beforeTask,
    });

    agents.push(factory);

    return factory;
  };

  requester = await (await create({ name: "alice", network })).connect();

  agents.push(requester, await coderHandle.connect({ onTask: coder.onTask }));

  await connectFactory();
};

const proposeFeature = (input: Record<string, unknown> = {}) =>
  requester.propose(AGENT_ADDRESS, REQUEST, {
    skill: BUILD_FEATURE_SKILL_NAME,
    input: { repository: REPOSITORY, ...input },
    attachments: [
      attachment(SPEC, { name: "spec.md", mimeType: "text/markdown" }),
    ],
  });

const savedBuild = () =>
  FeatureBuildModel.findOne({ repository: REPOSITORY }).lean();

useMemoryMongo(database);

beforeEach(async () => {
  agents = [];

  await FeatureBuildModel.deleteMany({});
});

afterEach(async () => {
  await Promise.all(agents.map((agent) => agent.close()));
});

describe("Build Feature", () => {
  it("has the coder plan in the repository, opens stacked pull requests held to their rows, and reviews the top against every row", async () => {
    await connectAgents();

    const task = await proposeFeature({
      baseBranch: "develop",
      maxPullRequests: 2,
    });

    const artifacts = await task.result();
    const plan = artifactText(artifacts, "plan.md");

    expect(plan).toContain(`# ${REQUEST}`);
    expect(plan).toContain("## 1. Add the gift card model");
    expect(plan).toContain("- r1: A gift card has a unique 16-digit code");
    expect(plan).toContain("## 2. Redeem gift cards at checkout");
    expect(plan).toContain("- r5: The receipt lists the redeemed gift card");
    expect(plan).not.toContain("## 3.");

    expect(plan).toContain(
      "## Open questions\n\n- Whether a gift card can be split across orders",
    );

    expect(coder.investigations()).toHaveLength(0);

    const [planned, replanned, ...otherPlans] = coder.plans();

    expect(otherPlans).toEqual([]);

    expect(planned?.input).toEqual({
      repository: REPOSITORY,
      model: DEFAULT_MODEL,
      baseBranch: "develop",
    });

    expect(planned?.text).toContain(REQUEST);
    expect(planned?.text).toContain(SPEC);
    expect(planned?.text).toContain("Plan at most 2 steps");
    expect(planned?.text).not.toContain("realBug");
    expect(planned?.text).toContain("as feature-planning.md");

    expect(planned?.attachments.map(({ name }) => name)).toEqual([
      "feature-planning.md",
    ]);

    await expect(planned?.attachments[0]?.text()).resolves.toMatch(
      /^# Feature planning/,
    );

    expect(replanned?.attachments.map(({ name }) => name)).toEqual([
      "feature-planning.md",
    ]);

    expect(replanned?.input).toEqual({
      repository: REPOSITORY,
      model: DEFAULT_MODEL,
      pullRequest: 21,
    });

    expect(replanned?.text).toContain(
      "2. Redeem gift cards at checkout: Subtract the balance from the order total.\n\nList the redeemed card.",
    );

    const [first, second, ...otherPullRequests] = coder.pullRequests();

    expect(otherPullRequests).toEqual([]);

    expect(first?.input).toEqual({
      repository: REPOSITORY,
      model: DEFAULT_MODEL,
      baseBranch: "develop",
      draft: false,
      monitorCi: true,
    });

    expect(await sentLedger(first!)).toEqual([
      { id: "r1", text: "A gift card has a unique 16-digit code" },
      { id: "r2", text: "A gift card's balance is stored in cents" },
    ]);

    expect(second?.input).toEqual({
      repository: REPOSITORY,
      model: DEFAULT_MODEL,
      stackOn: 21,
      draft: false,
      monitorCi: true,
    });

    expect(coder.reviewMonitors()).toEqual(
      [21, 22].map((pullRequest) =>
        expect.objectContaining({
          skill: MONITOR_REVIEWS_SKILL_NAME,
          trigger: REVIEW_FEEDBACK_TRIGGER_NAME,
          config: {
            repository: REPOSITORY,
            pullRequest,
            model: DEFAULT_MODEL,
            monitorCi: true,
          },
        }),
      ),
    );

    expect(await ledgerIds(second)).toEqual(["r6", "r7", "r8"]);

    expect(second?.text).toContain(
      'Implement step 2 of 2 of the feature below, "Redeem gift cards at checkout"',
    );

    expect(second?.text).toContain(
      "r8: The receipt lists the redeemed gift card",
    );

    expect(second?.text).toContain(PLAN_MARKDOWN);

    const [review, ...otherReviews] = coder.reviews();

    expect(otherReviews).toEqual([]);

    expect(review?.input).toEqual({
      repository: REPOSITORY,
      model: DEFAULT_MODEL,
      pullRequest: 22,
    });

    expect(await ledgerIds(review)).toEqual(["r1", "r2", "r6", "r7", "r8"]);
    expect(review?.text).toContain("the top of the stack");

    expect(artifactText(artifacts, "pull-requests.md")).toBe(
      `${CODER_AGENT_NAME} opened 2 stacked pull requests for ${REQUEST}, and its review of the top of the ` +
        "stack found all 5 acceptance rows met. Merge them in order, starting with the first.\n\n" +
        "1. Add the gift card model: https://github.com/acme/shop/pull/21\n" +
        "2. Redeem gift cards at checkout: https://github.com/acme/shop/pull/22\n\n" +
        "## Acceptance\n\n" +
        "- [x] r1: A gift card has a unique 16-digit code (A test covers it.)\n" +
        "- [x] r2: A gift card's balance is stored in cents (A test covers it.)\n" +
        "- [x] r6: Checkout subtracts a gift card's balance from the total (A test covers it.)\n" +
        "- [x] r7: A gift card can't be redeemed past its balance (A test covers it.)\n" +
        "- [x] r8: The receipt lists the redeemed gift card (A test covers it.)",
    );

    await expect(savedBuild()).resolves.toMatchObject({
      status: "built",
      replanned: 1,
      openQuestions: PLAN.openQuestions,
      steps: [{ pullRequestNumber: 21 }, { pullRequestNumber: 22 }],
    });
  });

  it("builds the steps a later plan makes, and keeps the earlier plan when the coder can't plan again", async () => {
    await connectAgents();

    coder.options.plan = (task) =>
      plannedFrom(task) === 21
        ? {
            ...PLAN,
            steps: [
              {
                title: "Redeem gift cards in the cart",
                description: "The model already validates balances.",
                acceptance: ["The cart subtracts a gift card's balance"],
              },
              PLAN.steps[2]!,
            ],
          }
        : PLAN;

    coder.options.planFailure = (task) =>
      plannedFrom(task) === 22 ? "The sandbox ran out of disk." : undefined;

    const artifacts = await (await proposeFeature()).result();

    expect(coder.plans().map(plannedFrom)).toEqual([undefined, 21, 22]);

    expect(artifactText(artifacts, "pull-requests.md")).toContain(
      "1. Add the gift card model: https://github.com/acme/shop/pull/21\n" +
        "2. Redeem gift cards in the cart: https://github.com/acme/shop/pull/22\n" +
        "3. Show gift cards on the receipt: https://github.com/acme/shop/pull/23",
    );

    const [, second, third] = coder.pullRequests();

    expect(await sentLedger(second!)).toEqual([
      { id: "r6", text: "The cart subtracts a gift card's balance" },
    ]);

    expect(await ledgerIds(third)).toEqual(["r7"]);

    expect(await ledgerIds(coder.reviews()[0])).toEqual([
      "r1",
      "r2",
      "r6",
      "r7",
    ]);

    await expect(savedBuild()).resolves.toMatchObject({ replanned: 2 });
  });

  it("repairs the rows the review finds unmet once, on the top of the stack, and reviews again", async () => {
    await connectAgents();

    coder.options.acceptance = (rows) => ({
      rows: rows.map(({ id }) => ({
        id,
        met: id !== "r7" || coder.reviews().length > 1,
        reason: id === "r7" ? "No test redeems past the balance." : "",
      })),
    });

    const artifacts = await (await proposeFeature()).result();
    const [first, second, third, repair, ...others] = coder.pullRequests();

    expect(
      [first, second, third].map((task) => task && plannedFrom(task)),
    ).toEqual([undefined, undefined, undefined]);

    expect(others).toEqual([]);

    expect(repair?.input).toEqual({
      repository: REPOSITORY,
      model: DEFAULT_MODEL,
      pullRequest: 23,
      monitorCi: true,
    });

    expect(coder.reviewMonitors()).toHaveLength(3);

    expect(await sentLedger(repair!)).toEqual([
      { id: "r7", text: "A gift card can't be redeemed past its balance" },
    ]);

    expect(repair?.text).toContain(
      "r7: A gift card can't be redeemed past its balance The review saw: No test redeems past the balance.",
    );

    expect(coder.reviews().map(({ input }) => input)).toEqual([
      { repository: REPOSITORY, model: DEFAULT_MODEL, pullRequest: 23 },
      { repository: REPOSITORY, model: DEFAULT_MODEL, pullRequest: 23 },
    ]);

    expect(await ledgerIds(coder.reviews()[1])).toEqual([
      "r1",
      "r2",
      "r6",
      "r7",
      "r9",
    ]);

    expect(artifactText(artifacts, "pull-requests.md")).toContain(
      "found all 5 acceptance rows met",
    );

    await expect(savedBuild()).resolves.toMatchObject({ status: "built" });
  });

  it("has the coder plan, build, review, repair and address review feedback on the model its input chose", async () => {
    await connectAgents();

    coder.options.acceptance = (rows) => ({
      rows: rows.map(({ id }) => ({
        id,
        met: id !== "r7" || coder.reviews().length > 1,
        reason: "",
      })),
    });

    await (await proposeFeature({ model: "gpt-6.2-sol" })).result();

    const coderTasks = [
      ...coder.plans(),
      ...coder.pullRequests(),
      ...coder.reviews(),
    ];

    expect(coder.plans()).toHaveLength(3);
    expect(coder.pullRequests()).toHaveLength(4);
    expect(coder.reviews()).toHaveLength(2);

    expect(coderTasks.map(({ input }) => input)).toEqual(
      coderTasks.map(() => expect.objectContaining({ model: "gpt-6.2-sol" })),
    );

    expect(coder.reviewMonitors().map(({ config }) => config)).toMatchObject([
      { model: "gpt-6.2-sol", monitorCi: true },
      { model: "gpt-6.2-sol", monitorCi: true },
      { model: "gpt-6.2-sol", monitorCi: true },
    ]);
  });

  it("rejects a model whose provider has no API key", async () => {
    await connectAgents();

    await expect(proposeFeature({ model: "claude-opus-5-5" })).rejects.toThrow(
      "claude-opus-5-5 isn't available right now. Choose another model",
    );

    expect(coder.onTask).not.toHaveBeenCalled();
  });

  it("reports the rows still unmet after the one repair round", async () => {
    await connectAgents();

    coder.options.acceptance = (rows) => ({
      rows: rows
        .filter(({ id }) => id !== "r9")
        .map(({ id }) => ({
          id,
          met: id !== "r7",
          reason: id === "r7" ? "No test redeems past the balance." : "",
        })),
    });

    const report = artifactText(
      await (await proposeFeature()).result(),
      "pull-requests.md",
    );

    expect(coder.reviews()).toHaveLength(2);
    expect(coder.pullRequests()).toHaveLength(4);

    expect(report).toContain(
      `${CODER_AGENT_NAME} opened 3 stacked pull requests for ${REQUEST}, but 2 of 5 acceptance rows are unmet: r7, r9.`,
    );

    expect(report).toContain(
      "- [x] r1: A gift card has a unique 16-digit code",
    );

    expect(report).toContain(
      "- [ ] r7: A gift card can't be redeemed past its balance (No test redeems past the balance.)",
    );

    expect(report).toContain(
      "- [ ] r9: The receipt lists the redeemed gift card (It was not judged.)",
    );

    await expect(savedBuild()).resolves.toMatchObject({
      status: "unmet",
      failure: "2 of 5 acceptance rows are unmet: r7, r9.",
    });
  });

  it("says the rows were not judged when the review delivers no acceptance.json, without a repair", async () => {
    await connectAgents();

    coder.options.acceptance = () => undefined;

    const report = artifactText(
      await (await proposeFeature()).result(),
      "pull-requests.md",
    );

    expect(coder.reviews()).toHaveLength(1);
    expect(coder.pullRequests()).toHaveLength(3);

    expect(report).toContain(
      `but its acceptance rows were not judged: ${CODER_AGENT_NAME}'s review delivered no acceptance.json`,
    );

    expect(report).toContain("- [ ] r1:");
    await expect(savedBuild()).resolves.toMatchObject({ status: "unmet" });
  });

  it("fails when the coder plans no steps", async () => {
    await connectAgents();

    coder.options.plan = { ...PLAN, steps: [] };

    await expect((await proposeFeature()).result()).rejects.toThrow(
      /planned no steps/,
    );

    expect(coder.pullRequests()).toHaveLength(0);
    await expect(savedBuild()).resolves.toMatchObject({ status: "failed" });
  });

  it("resumes from its checkpoint without planning or reopening finished steps", async () => {
    await connectAgents(async (task) => {
      await FeatureBuildModel.create({
        taskId: task.id,
        principal: "guest:alice",
        repository: REPOSITORY,
        title: REQUEST,
        status: "failed",
        summary: PLAN.summary,
        notes: PLAN_MARKDOWN,
        replanned: 1,
        steps: planSteps(PLAN.steps, 3).map((step, index) =>
          Object.assign(
            new FeatureStep(),
            step,
            index === 0
              ? {
                  pullRequestUrl: "https://github.com/acme/shop/pull/7",
                  pullRequestNumber: 7,
                }
              : {},
          ),
        ),
      });
    });

    coder.options.plan = { ...PLAN, steps: PLAN.steps.slice(2) };

    const artifacts = await (await proposeFeature()).result();

    expect(coder.plans().map(plannedFrom)).toEqual([21]);

    expect(artifactText(artifacts, "plan.md")).toContain(
      "## 3. Show gift cards on the receipt",
    );

    expect(coder.pullRequests().map(({ input }) => input)).toEqual([
      {
        repository: REPOSITORY,
        model: DEFAULT_MODEL,
        stackOn: 7,
        draft: false,
        monitorCi: true,
      },
      {
        repository: REPOSITORY,
        model: DEFAULT_MODEL,
        stackOn: 21,
        draft: false,
        monitorCi: true,
      },
    ]);

    expect(await ledgerIds(coder.pullRequests()[0])).toEqual(["r3", "r4"]);

    expect(artifactText(artifacts, "pull-requests.md")).toContain(
      "1. Add the gift card model: https://github.com/acme/shop/pull/7\n" +
        "2. Redeem gift cards at checkout: https://github.com/acme/shop/pull/21\n" +
        "3. Show gift cards on the receipt: https://github.com/acme/shop/pull/22",
    );
  });

  it("resumes in a new session by following the pull request still in flight instead of proposing it again", async () => {
    const releaseSecondStep = Promise.withResolvers<void>();
    const implementChange = vi.spyOn(CoderServices, "implementChange");
    const attempts: IncomingTask[] = [];

    await connectAgents(async (incoming) => {
      attempts.push(incoming);
    });

    coder.options.beforePullRequest = (task) =>
      pullRequestNumber(task) === 22
        ? releaseSecondStep.promise
        : Promise.resolve();

    const task = await proposeFeature();

    await vi.waitFor(() => expect(coder.pullRequests()).toHaveLength(2));

    await agents.at(-1)?.close();
    await connectFactory();
    await vi.waitFor(() => expect(implementChange).toHaveBeenCalledTimes(3));

    releaseSecondStep.resolve();

    const artifacts = await task.result();

    expect(attempts.map(({ attempt }) => attempt)).toEqual([1, 2]);
    expect(coder.plans().map(plannedFrom)).toEqual([undefined, 21, 22]);
    expect(coder.pullRequests()).toHaveLength(3);

    expect(coder.pullRequests()[1]?.id).toBe(
      coderTaskKey(attempts[1]!, "step-1"),
    );

    expect(artifactText(artifacts, "pull-requests.md")).toContain(
      "1. Add the gift card model: https://github.com/acme/shop/pull/21\n" +
        "2. Redeem gift cards at checkout: https://github.com/acme/shop/pull/22\n" +
        "3. Show gift cards on the receipt: https://github.com/acme/shop/pull/23",
    );
  });

  it("stops the stack at a step the coder agent fails, keeping the pull requests already opened", async () => {
    await connectAgents();

    coder.options.pullRequestFailure = (task) =>
      pullRequestNumber(task) === 22 ? "Can't push to acme/shop." : undefined;

    const artifacts = await (await proposeFeature()).result();

    expect(artifactText(artifacts, "pull-requests.md")).toBe(
      `The stack stopped at step 2, since ${CODER_AGENT_NAME} failed: Can't push to acme/shop.\n\n` +
        "1. Add the gift card model: https://github.com/acme/shop/pull/21\n" +
        "2. Redeem gift cards at checkout: not opened\n" +
        "3. Show gift cards on the receipt: not opened",
    );

    expect(coder.reviews()).toHaveLength(0);

    await expect(savedBuild()).resolves.toMatchObject({
      status: "failed",
      failure: "Can't push to acme/shop.",
    });
  });

  it("rejects a Build Feature schedule", async () => {
    await connectAgents();

    await expect(
      requester.schedule(AGENT_ADDRESS, REQUEST, {
        skill: BUILD_FEATURE_SKILL_NAME,
        input: { repository: REPOSITORY },
        cron: { expression: "0 9 * * *" },
      }),
    ).rejects.toThrow(TaskRejectedError);
  });
});
