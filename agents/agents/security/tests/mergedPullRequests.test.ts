import { useMemoryMongo } from "@agentjam/lib-testing";
import {
  create,
  MemoryRelay,
  TaskRejectedError,
  type Agent,
  type TriggerContext,
  type TriggerSchedule,
} from "@agentjam/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_NAME, MERGED_PR_SKILL_NAME } from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { database } from "../src/database/models.js";
import { MERGED_PR_TRIGGER_NAME } from "../src/github/constants.js";
import { MergeScheduleModel } from "../src/github/models.js";
import { GitHubServices } from "../src/github/services.js";
import { WatermarkModel } from "../src/watermarks/models.js";
import {
  createMockModels,
  GITHUB_REPOSITORY,
  promptOf,
  pullRequest,
  REPORT,
  reportText,
  stubAssessment,
  stubGitHub,
  type MockModels,
} from "./fakes.js";

vi.mock("../src/connections/constants.js", () => ({
  githubOAuth: {
    provider: "github",
    scopes: ["repo"],
    authorize: async () => undefined,
    token: async () => "gh-test-token",
    release: async () => {},
    watch: () => () => {},
  },
}));

const REPOSITORY = "acme/shop";

const SITE_URL = "https://shop.example.com";

const CHANGED_FILE = {
  filename: "src/checkout/coupon.ts",
  status: "modified",
  additions: 3,
  deletions: 1,
  patch: "-  if (code) applyCoupon(code);\n+  applyCoupon(code.trim());",
};

const WATERMARK_KEY = "alice/schedule-1";

const SCHEDULE: TriggerSchedule = {
  id: "schedule-1",
  from: "alice",
  principal: "owner@example.com",
  text: "Test each merge",
  skill: MERGED_PR_SKILL_NAME,
  trigger: MERGED_PR_TRIGGER_NAME,
  config: { repository: REPOSITORY },
};

const minutesFrom = (date: Date, minutes: number) =>
  new Date(date.getTime() + minutes * 60_000);

const triggerContext = (fire: TriggerContext["fire"]): TriggerContext => ({
  fire,
  credentials: vi.fn().mockResolvedValue("gh-test-token"),
  account: async () => undefined,
  connectionFetch: () => fetch,
  connectionConfig: async () => ({}),
});

let network: MemoryRelay;
let requester: Agent;
let security: Agent;
let models: MockModels;

useMemoryMongo(database);

beforeEach(async () => {
  await Promise.all([
    WatermarkModel.deleteMany({}),
    MergeScheduleModel.deleteMany({}),
  ]);

  models = createMockModels(() => ({
    requiresLogin: false,
    reason: "The test only targets public pages.",
  }));

  stubAssessment();

  network = new MemoryRelay();

  const handle = await create({
    name: AGENT_NAME,
    network,
    ...AgentServices.profile(),
  });

  security = await handle.connect(AgentServices.connection(models.modelFor));
  requester = await (await create({ name: "alice", network })).connect();
});

afterEach(async () => {
  await requester.close();
  await security.close();
});

describe("Test Merged Pull Requests", () => {
  it("tests a pull request merged after the schedule starts, focusing on its changes", async () => {
    const now = new Date();

    stubGitHub({
      [`/repos/${REPOSITORY}`]: GITHUB_REPOSITORY,
      [`/repos/${REPOSITORY}/pulls`]: [
        pullRequest(7, minutesFrom(now, 1)),
        pullRequest(6, null),
        pullRequest(5, minutesFrom(now, -60)),
      ],
      [`/repos/${REPOSITORY}/pulls/7`]: pullRequest(7, minutesFrom(now, 1)),
      [`/repos/${REPOSITORY}/pulls/7/files`]: [CHANGED_FILE],
    });

    const schedule = await requester.schedule(AGENT_NAME, "Test each merge", {
      skill: MERGED_PR_SKILL_NAME,
      input: { url: SITE_URL },
      trigger: {
        name: MERGED_PR_TRIGGER_NAME,
        config: { repository: REPOSITORY },
      },
    });

    const { value: run } = await schedule.runs()[Symbol.asyncIterator]().next();

    expect(run.event?.id).toBe("github:42#7:merged");
    expect(reportText(await run.result())).toBe(REPORT);

    const prompt = promptOf(models.director);

    expect(prompt).toContain("Pull request 7");
    expect(prompt).toContain(CHANGED_FILE.filename);
    expect(prompt).toContain("applyCoupon(code.trim())");

    expect(prompt).toContain(
      "Focus on the pages and behavior its changes affect",
    );

    await schedule.end();
  });

  it("refuses to run as a one-off task", async () => {
    await expect(
      requester.propose(AGENT_NAME, "Test the latest merge", {
        skill: MERGED_PR_SKILL_NAME,
        input: { url: SITE_URL },
      }),
    ).rejects.toThrow(TaskRejectedError);
  });

  it("fires merged pull requests in merge order from the watermark stored in MongoDB", async () => {
    const since = new Date("2026-11-01T12:00:00Z");

    await WatermarkModel.create({
      _id: WATERMARK_KEY,
      watermark: { since: since.toISOString(), etag: null },
      updatedAt: since,
    });

    stubGitHub({
      [`/repos/${REPOSITORY}`]: GITHUB_REPOSITORY,
      [`/repos/${REPOSITORY}/pulls`]: [
        pullRequest(4, null),
        pullRequest(3, minutesFrom(since, 2)),
        pullRequest(2, minutesFrom(since, 1)),
        pullRequest(1, minutesFrom(since, -1)),
      ],
    });

    const fire = vi.fn<TriggerContext["fire"]>(async () => {});

    const activation =
      await GitHubServices.mergedPullRequestTrigger().onScheduleActive(
        SCHEDULE,
        triggerContext(fire),
      );

    await vi.waitFor(() => expect(fire).toHaveBeenCalledTimes(2));

    expect(fire.mock.calls.map(([event]) => event.id)).toEqual([
      "github:42#2:merged",
      "github:42#3:merged",
    ]);

    expect(fire.mock.calls[0]?.[0].data).toMatchObject({
      repository: REPOSITORY,
      number: 2,
      mergeCommitSha: "sha-2",
    });

    await vi.waitFor(async () => {
      const stored = await WatermarkModel.findById(WATERMARK_KEY).lean();

      expect(stored?.watermark.since).toBe(minutesFrom(since, 2).toISOString());
    });

    await activation?.stop?.({ reason: "handover" });
  });

  it("keeps a schedule's deployment environment for its runs until the schedule ends", async () => {
    stubGitHub({
      [`/repos/${REPOSITORY}`]: GITHUB_REPOSITORY,
      [`/repos/${REPOSITORY}/pulls`]: [],
    });

    const activate = () =>
      GitHubServices.mergedPullRequestTrigger().onScheduleActive(
        {
          ...SCHEDULE,
          config: {
            repository: REPOSITORY,
            deploymentEnvironment: "production",
          },
        },
        triggerContext(vi.fn()),
      );

    const handedOver = await activate();
    await handedOver?.stop?.({ reason: "handover" });

    expect(await GitHubServices.deploymentEnvironmentOf(SCHEDULE.id)).toBe(
      "production",
    );

    const ended = await activate();
    await ended?.stop?.({ reason: "ended" });

    expect(
      await GitHubServices.deploymentEnvironmentOf(SCHEDULE.id),
    ).toBeUndefined();
  });

  it("offers the SDK trigger's config with the deployment environment added", () => {
    const [, skill] = AgentServices.profile().skills ?? [];
    const config = skill?.triggers?.[MERGED_PR_TRIGGER_NAME]?.config;

    expect(config).toMatchObject({
      properties: {
        repository: expect.any(Object),
        branch: expect.any(Object),
        pollIntervalMinutes: expect.any(Object),
        deploymentEnvironment: expect.any(Object),
      },
      required: ["repository"],
    });
  });

  it("clears watermarks of schedules that stopped polling a month ago", async () => {
    const indexes = await WatermarkModel.collection.indexes();

    expect(indexes).toContainEqual(
      expect.objectContaining({
        key: { updatedAt: 1 },
        expireAfterSeconds: 30 * 24 * 60 * 60,
      }),
    );
  });
});
