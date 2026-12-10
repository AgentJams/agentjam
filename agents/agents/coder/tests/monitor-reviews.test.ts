import { useMemoryMongo } from "@agentjam/lib-testing";
import {
  AccessRequiredError,
  create,
  defineSkill,
  MemoryRelay,
  type Agent,
  type Envelope,
  type TriggerContext,
  type TriggerSchedule,
} from "@agentjam/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  AGENT_NAME,
  MONITOR_REVIEWS_SKILL_NAME,
} from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { monitorReviewsInputSchema } from "../src/agent/skills/monitorPullRequestReviews.js";
import { ConversationCommands } from "../src/conversations/commands.js";
import { PullRequestConversationModel } from "../src/conversations/models.js";
import { database } from "../src/database/models.js";
import { GitHubServices } from "../src/github/services.js";
import type { ReviewState } from "../src/github/types.js";
import {
  DEFAULT_MODEL,
  DEFAULT_THINKING_LEVEL,
  PULL_REQUEST_FILE_PATH,
  REVIEW_REPLIES_FILE_PATH,
} from "../src/pi/constants.js";
import { sessionId } from "../src/pi/utils.js";
import { ReviewWatchCommands } from "../src/reviews/commands.js";
import {
  IDLE_WATCH_MS,
  RECONCILE_INTERVAL_MS,
  REPLY_MARKER,
  REVIEW_FEEDBACK_TRIGGER_NAME,
  REVIEW_QUIET_MS,
  WATCH_TICK_MS,
} from "../src/reviews/constants.js";
import {
  HandledFeedbackModel,
  ReviewWatchModel,
} from "../src/reviews/models.js";
import { ReviewWatchServices } from "../src/reviews/services.js";
import {
  reviewFeedbackConfigSchema,
  type ReviewFeedbackConfig,
} from "../src/reviews/types.js";
import {
  nextWatchStep,
  pendingFeedback,
  withMarker,
} from "../src/reviews/utils.js";
import { CodingSandbox } from "../src/sandbox/services.js";
import {
  REVIEW_DIRECTORY,
  REVIEW_THREADS_FILE_PATH,
} from "../src/task/constants.js";
import { WebhookServices } from "../src/webhooks/services.js";
import {
  fakeSandbox,
  REPOSITORY,
  signedDelivery,
  textArtifact,
  USER,
  WEBHOOK_SECRET,
  type FakeSandbox,
} from "./fakes.js";

vi.mock("../src/connections/constants.js", () => ({
  githubOAuth: {
    provider: "github-app",
    scopes: [],
    authorize: async () => undefined,
    token: async () => "gh-test-token",
    release: async () => {},
    watch: () => () => {},
  },
}));

vi.mock("../src/checkpoints/commands.js");

vi.mock("../src/credentials/commands.js");

vi.mock("../src/sandbox/services.js", () => ({
  CodingSandbox: {
    supportsModel: vi.fn(),
    boot: vi.fn(),
    reconnect: vi.fn(),
    adopt: vi.fn(),
  },
}));

vi.mock("../src/snapshots/services.js", () => ({
  RepoSnapshotServices: {
    claim: async () => undefined,
    replace: async () => {},
  },
}));

const PULL_REQUEST_URL = "https://github.com/acme/widgets/pull/12";
const LONG_AGO = "2026-01-01T00:00:00Z";
const CONFIG = { repository: "acme/widgets", pullRequest: 12 };
const WATCH_KEY = { requester: "alice", scheduleId: "schedule-1" };
const MERGED: ReviewState = { status: "MERGED", threads: [], reviews: [] };
const QUIET: ReviewState = { status: "OPEN", threads: [], reviews: [] };

const SCHEDULE: TriggerSchedule<ReviewFeedbackConfig> = {
  id: WATCH_KEY.scheduleId,
  from: WATCH_KEY.requester,
  principal: `guest:${WATCH_KEY.requester}`,
  text: "",
  skill: MONITOR_REVIEWS_SKILL_NAME,
  trigger: REVIEW_FEEDBACK_TRIGGER_NAME,
  config: reviewFeedbackConfigSchema.parse(CONFIG),
};

const comment = (id: string, body: string, createdAt = LONG_AGO) => ({
  id,
  author: "bob",
  isBot: false,
  body,
  createdAt,
});

const openState = (createdAt = LONG_AGO): ReviewState => ({
  status: "OPEN",
  threads: [
    {
      id: "T1",
      path: "src/coupons.ts",
      line: 4,
      isResolved: false,
      isOutdated: false,
      comments: [
        comment("C1", "Trim the code before upper-casing it.", createdAt),
      ],
    },
    {
      id: "T2",
      path: "src/coupons.ts",
      line: 9,
      isResolved: true,
      isOutdated: false,
      comments: [comment("C2", "Nit: rename this.")],
    },
  ],
  reviews: [
    {
      ...comment("R1", "Looks close, a couple of things."),
      state: "COMMENTED",
    },
  ],
});

const reviewCommentDelivery = (secret = WEBHOOK_SECRET) =>
  signedDelivery(
    "pull_request_review_comment",
    {
      action: "created",
      repository: { id: REPOSITORY.id },
      pull_request: { number: 12 },
    },
    secret,
  );

const triggerContext = (fire: TriggerContext["fire"]): TriggerContext => ({
  fire,
  credentials: vi.fn().mockResolvedValue("gh-test-token"),
  account: async () => undefined,
  connectionFetch: () => fetch,
  connectionConfig: async () => ({}),
});

const createWatch = (fields: object = {}) =>
  ReviewWatchModel.create({
    ...WATCH_KEY,
    principal: "alice",
    repository: "acme/widgets",
    repositoryId: REPOSITORY.id,
    pullRequest: 12,
    nextCheckAt: new Date(),
    activeAt: new Date(),
    ...fields,
  });

let network: MemoryRelay;
let requester: Agent;
let coder: Agent;
let sandbox: FakeSandbox;

useMemoryMongo(database);

beforeEach(async () => {
  vi.resetAllMocks();
  await ReviewWatchModel.deleteMany({});
  await HandledFeedbackModel.deleteMany({});
  await PullRequestConversationModel.deleteMany({});

  sandbox = fakeSandbox(
    {
      [PULL_REQUEST_FILE_PATH]: { title: "Trim coupon codes" },
      [REVIEW_REPLIES_FILE_PATH]: {
        threads: [
          { threadId: "T1", reply: "Trimmed it first.", resolved: true },
          {
            threadId: "T9",
            reply: "Not one of the round's threads.",
            resolved: true,
          },
        ],
        comment: "Thanks, both addressed.",
      },
    },
    { commitCount: 1 },
  );

  vi.mocked(CodingSandbox.supportsModel).mockResolvedValue(true);

  vi.mocked(CodingSandbox.boot).mockResolvedValue(
    sandbox as unknown as CodingSandbox,
  );

  vi.spyOn(GitHubServices, "waitForAccess").mockResolvedValue(REPOSITORY);

  vi.spyOn(GitHubServices, "checkAccess").mockResolvedValue({
    status: "granted",
    repository: REPOSITORY,
  });

  vi.spyOn(GitHubServices, "getUser").mockResolvedValue(USER);

  vi.spyOn(GitHubServices, "getPullRequest").mockResolvedValue({
    number: 12,
    url: PULL_REQUEST_URL,
    headBranch: "agentjam/1234abcd",
    baseBranch: "main",
  });

  vi.spyOn(GitHubServices, "getReviewState").mockResolvedValue(openState());
  vi.spyOn(GitHubServices, "replyToThread").mockResolvedValue();
  vi.spyOn(GitHubServices, "resolveThread").mockResolvedValue();
  vi.spyOn(GitHubServices, "commentOnPullRequest").mockResolvedValue();

  network = new MemoryRelay();

  const handle = await create({
    name: AGENT_NAME,
    network,
    ...AgentServices.profile(),
  });

  coder = await handle.connect({ skills: AgentServices.skills });
  requester = await (await create({ name: "alice", network })).connect();
});

afterEach(async () => {
  vi.useRealTimers();
  await requester.close();
  await coder.close();
});

const monitor = (config: Record<string, unknown> = CONFIG) =>
  requester.schedule(AGENT_NAME, "Keep commits small.", {
    skill: MONITOR_REVIEWS_SKILL_NAME,
    input: {},
    trigger: { name: REVIEW_FEEDBACK_TRIGGER_NAME, config },
  });

const webhooks = () => WebhookServices.source(WEBHOOK_SECRET);

describe("Monitor Pull Request Reviews", () => {
  it("addresses a round of feedback, then ends the schedule once the pull request is merged", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });

    const schedule = await monitor();
    const runs = schedule.runs()[Symbol.asyncIterator]();
    const { value: first } = await runs.next();

    expect(first.event?.id).toBe("review:" + schedule.id + ":round-1");

    const reviews = textArtifact(await first.result(), "reviews.md");

    expect(sandbox.snapshot).toHaveBeenCalledWith({ keepsCheckout: false });
    expect(sandbox.close).toHaveBeenCalled();
    expect(sandbox.keep).not.toHaveBeenCalled();
    expect(sandbox.deliverOutputs).toHaveBeenCalledOnce();

    expect(sandbox.replaceDirectory).toHaveBeenCalledWith(REVIEW_DIRECTORY, [
      {
        path: REVIEW_THREADS_FILE_PATH,
        data: expect.stringContaining("Trim the code before upper-casing it."),
      },
    ]);

    expect(sandbox.code.mock.calls.at(-1)?.[0].prompt).toContain(
      `Read ${REVIEW_THREADS_FILE_PATH}`,
    );

    expect(CodingSandbox.boot).toHaveBeenCalledWith(
      expect.objectContaining({
        session: {
          id: sessionId(`reviews-${schedule.id}`),
          forkFrom: undefined,
        },
      }),
    );

    expect(GitHubServices.replyToThread).toHaveBeenCalledExactlyOnceWith(
      "gh-test-token",
      "T1",
      withMarker("Trimmed it first."),
    );

    expect(GitHubServices.resolveThread).toHaveBeenCalledExactlyOnceWith(
      "gh-test-token",
      "T1",
    );

    expect(GitHubServices.commentOnPullRequest).toHaveBeenCalledWith(
      "gh-test-token",
      { owner: "acme", name: "widgets" },
      12,
      withMarker("Thanks, both addressed."),
    );

    expect(reviews).toContain(
      `Addressed review feedback on ${PULL_REQUEST_URL}.`,
    );

    expect(reviews).toContain(
      "Pushed abc123. Replied to 1 thread and resolved 1.",
    );

    const handled = await HandledFeedbackModel.findOne({
      pullRequest: 12,
    }).lean();

    expect(handled?.commentIds).toEqual(["C1", "R1"]);

    vi.mocked(GitHubServices.getReviewState).mockResolvedValue(MERGED);
    await vi.advanceTimersByTimeAsync(WATCH_TICK_MS);

    const { value: last } = await runs.next();
    const summary = textArtifact(await last.result(), "reviews.md");

    expect(last.event?.id).toBe("review:" + schedule.id + ":end");
    expect(summary).toContain("## Round 1");
    expect(summary).toContain("The pull request was merged.");
    await expect(schedule.ended()).resolves.toContain("merged");

    await vi.waitFor(async () =>
      expect(await ReviewWatchModel.countDocuments()).toBe(0),
    );
  });

  it("starts its first round as a fork of the conversation that opened the pull request", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });

    await ConversationCommands.record({
      principal: "guest:alice",
      repositoryId: REPOSITORY.id,
      pullRequest: 12,
      sessionId: "task-that-opened-it",
      branch: "agentjam/1234abcd",
      purpose: "change",
    });

    await ConversationCommands.record({
      principal: "bob",
      repositoryId: REPOSITORY.id,
      pullRequest: 12,
      sessionId: "another-principals-task",
      branch: "agentjam/1234abcd",
      purpose: "change",
    });

    sandbox.forksSession.mockResolvedValue(true);

    const schedule = await monitor();
    const runs = schedule.runs()[Symbol.asyncIterator]();
    const { value: first } = await runs.next();

    await first.result();

    const { prompt } = sandbox.code.mock.calls[0]![0];

    expect(CodingSandbox.boot).toHaveBeenCalledWith(
      expect.objectContaining({
        session: {
          id: sessionId(`reviews-${schedule.id}`),
          forkFrom: "task-that-opened-it",
        },
      }),
    );

    expect(prompt).toContain("<New task in this conversation>");

    expect(prompt).toContain(
      "the task in which you made this pull request's change and opened it",
    );

    expect(prompt).toContain(`Read ${REVIEW_THREADS_FILE_PATH}`);
  });

  it("gives a round its feedback alone once the watch has its own conversation, or the opener's is gone", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });

    await ConversationCommands.record({
      principal: "guest:alice",
      repositoryId: REPOSITORY.id,
      pullRequest: 12,
      sessionId: "task-that-opened-it",
      branch: "agentjam/1234abcd",
      purpose: "change",
    });

    const schedule = await monitor();
    const runs = schedule.runs()[Symbol.asyncIterator]();
    const { value: first } = await runs.next();

    await first.result();

    expect(sandbox.code.mock.calls[0]![0].prompt).toMatch(/^<Review Feedback>/);
  });

  it("ends the schedule from the run that addresses its last round", async () => {
    const schedule = await monitor({ ...CONFIG, maxRounds: 1 });
    const runs = schedule.runs()[Symbol.asyncIterator]();
    const { value: run } = await runs.next();
    const reviews = textArtifact(await run.result(), "reviews.md");

    expect(reviews).toContain("## Round 1");

    expect(reviews).toContain(
      "Addressed the most rounds this schedule allows, 1.",
    );

    await expect(schedule.ended()).resolves.toContain("most rounds");
    expect(GitHubServices.replyToThread).toHaveBeenCalledOnce();
  });

  it("waits before checking again after a round fails", async () => {
    vi.mocked(CodingSandbox.boot).mockRejectedValue(new Error("E2B is down"));

    const schedule = await monitor();
    const runs = schedule.runs()[Symbol.asyncIterator]();
    const { value: run } = await runs.next();

    await expect(run.result()).rejects.toThrow("E2B is down");

    const watch = await ReviewWatchModel.findOne({
      scheduleId: schedule.id,
    }).lean();

    expect(watch?.roundStartedAt).toBeUndefined();

    expect(watch?.nextCheckAt.getTime()).toBeGreaterThan(
      Date.now() + RECONCILE_INTERVAL_MS - 60_000,
    );

    expect(await HandledFeedbackModel.countDocuments()).toBe(0);

    await schedule.end();
  });

  it("refuses one-off tasks and cron schedules", async () => {
    await expect(
      requester.propose(AGENT_NAME, "", {
        skill: MONITOR_REVIEWS_SKILL_NAME,
        input: {},
      }),
    ).rejects.toThrow("runs only as a triggered schedule");

    await expect(
      requester.schedule(AGENT_NAME, "", {
        skill: MONITOR_REVIEWS_SKILL_NAME,
        input: {},
        cron: { expression: "0 9 * * 1" },
      }),
    ).rejects.toThrow("runs only as a triggered schedule");
  });

  it("accepts proposals that only prepare its connections", async () => {
    const answers: Envelope[] = [];
    const onError = vi.fn();
    const connect = network.connect.bind(network);

    vi.spyOn(network, "connect").mockImplementation((name, receive, ...rest) =>
      connect(
        name,
        async (envelope) => {
          answers.push(envelope);
          await receive(envelope);
        },
        ...rest,
      ),
    );

    const ship = defineSkill({
      name: "ship",
      description: "Opens a pull request and has its reviews addressed",
      delegates: [{ agent: AGENT_NAME, skill: MONITOR_REVIEWS_SKILL_NAME }],
      perform: () => "Shipped",
    });

    const factory = await (
      await create({
        name: "factory",
        network,
        description: "Ships changes",
        skills: [ship],
      })
    ).connect({ skills: [ship], onError });

    await requester.propose("factory", "Ship it", { skill: "ship" });
    await factory.close();

    expect(onError).not.toHaveBeenCalled();

    expect(answers).toContainEqual(
      expect.objectContaining({ type: "task.accept" }),
    );
  });

  it("runs a round on the model its config names over its input's", async () => {
    const schedule = await requester.schedule(AGENT_NAME, "", {
      skill: MONITOR_REVIEWS_SKILL_NAME,
      input: {},
      trigger: {
        name: REVIEW_FEEDBACK_TRIGGER_NAME,
        config: { ...CONFIG, model: "claude-opus-5-5", monitorCi: false },
      },
    });

    const runs = schedule.runs()[Symbol.asyncIterator]();
    const { value: first } = await runs.next();

    await first.result();

    expect(CodingSandbox.boot).toHaveBeenCalledWith(
      expect.objectContaining({ model: "claude-opus-5-5" }),
    );
  });

  it.each([
    [{ thinkingLevel: "high" }, "high"],
    [{}, "medium"],
  ])(
    "runs a round with config %o at the thinking level %s",
    async (thinking, thinkingLevel) => {
      const schedule = await requester.schedule(AGENT_NAME, "", {
        skill: MONITOR_REVIEWS_SKILL_NAME,
        input: {},
        trigger: {
          name: REVIEW_FEEDBACK_TRIGGER_NAME,
          config: { ...CONFIG, ...thinking },
        },
      });

      const runs = schedule.runs()[Symbol.asyncIterator]();
      const { value: first } = await runs.next();

      await first.result();

      expect(CodingSandbox.boot).toHaveBeenCalledWith(
        expect.objectContaining({ thinkingLevel }),
      );
    },
  );

  it("takes a subscription's missing input as its defaults", () => {
    expect(monitorReviewsInputSchema.parse(undefined)).toEqual({
      model: DEFAULT_MODEL,
      thinkingLevel: DEFAULT_THINKING_LEVEL,
      monitorCi: false,
    });
  });

  it("takes one pull request's repository and number in its trigger config", () => {
    const config = z.toJSONSchema(reviewFeedbackConfigSchema, { io: "input" });

    expect(Object.keys(config.properties ?? {})).toEqual([
      "repository",
      "pullRequest",
      "maxRounds",
      "includeBots",
      "model",
      "thinkingLevel",
      "monitorCi",
    ]);

    expect(config.required).toEqual(["repository", "pullRequest"]);
  });
});

describe("review_feedback trigger", () => {
  it("fires the next round once there's quiet feedback, and records it as running", async () => {
    await createWatch({ round: 2 });

    const fire = vi.fn<TriggerContext["fire"]>(async () => {});

    const activation = await ReviewWatchServices.watch(
      SCHEDULE,
      triggerContext(fire),
    );

    await vi.waitFor(async () => {
      const watch = await ReviewWatchModel.findOne(WATCH_KEY).lean();

      expect(watch?.roundStartedAt).toBeInstanceOf(Date);
    });

    expect(fire).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        id: "review:schedule-1:round-3",
        data: {
          ...CONFIG,
          maxRounds: 5,
          includeBots: false,
          kind: "round",
          round: 3,
        },
      }),
    );

    expect((await ReviewWatchModel.findOne(WATCH_KEY).lean())?.round).toBe(3);

    await activation.stop?.({ reason: "closing" });
  });

  it("doesn't leave a round running when its run finishes before the event's fire returns", async () => {
    await createWatch({ round: 2 });

    const fire = vi.fn<TriggerContext["fire"]>(async () => {
      await ReviewWatchCommands.finishRound(
        WATCH_KEY,
        new Date(Date.now() + RECONCILE_INTERVAL_MS),
      );
    });

    const activation = await ReviewWatchServices.watch(
      SCHEDULE,
      triggerContext(fire),
    );

    await vi.waitFor(() => expect(fire).toHaveBeenCalled());
    await activation.stop?.({ reason: "closing" });

    const watch = await ReviewWatchModel.findOne(WATCH_KEY).lean();

    expect(watch?.round).toBe(3);
    expect(watch?.roundStartedAt).toBeUndefined();
  });

  it("gives the round back and checks again later when its event can't be fired", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await createWatch({ round: 2 });

    const fire = vi.fn<TriggerContext["fire"]>(async () => {
      throw new Error("The relay is unreachable");
    });

    const activation = await ReviewWatchServices.watch(
      SCHEDULE,
      triggerContext(fire),
    );

    await vi.waitFor(() => expect(fire).toHaveBeenCalled());
    await activation.stop?.({ reason: "closing" });

    const watch = await ReviewWatchModel.findOne(WATCH_KEY).lean();

    expect(watch?.round).toBe(2);
    expect(watch?.roundStartedAt).toBeUndefined();

    expect(watch?.nextCheckAt.getTime()).toBeGreaterThan(
      Date.now() + RECONCILE_INTERVAL_MS - 60_000,
    );
  });

  it("checks again later, quietly, while the schedule waits on its human to connect again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await createWatch({ round: 2 });

    const fire = vi.fn<TriggerContext["fire"]>(async () => {});

    const credentials = vi
      .fn()
      .mockRejectedValue(
        new AccessRequiredError("github", "The grant is gone"),
      );

    const activation = await ReviewWatchServices.watch(SCHEDULE, {
      ...triggerContext(fire),
      credentials,
    });

    await vi.waitFor(() => expect(credentials).toHaveBeenCalled());
    await activation.stop?.({ reason: "closing" });

    const watch = await ReviewWatchModel.findOne(WATCH_KEY).lean();

    expect(fire).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();

    expect(watch?.nextCheckAt.getTime()).toBeGreaterThan(
      Date.now() + RECONCILE_INTERVAL_MS - 60_000,
    );
  });

  it("checks nothing while a round runs or before the next check is due", async () => {
    await createWatch({ roundStartedAt: new Date() });

    const activation = await ReviewWatchServices.watch(
      SCHEDULE,
      triggerContext(vi.fn()),
    );

    await ReviewWatchModel.updateOne(WATCH_KEY, {
      $unset: { roundStartedAt: 1 },
      $set: { nextCheckAt: new Date(Date.now() + 60_000) },
    });

    await activation.stop?.({ reason: "handover" });

    const later = await ReviewWatchServices.watch(
      SCHEDULE,
      triggerContext(vi.fn()),
    );

    await later.stop?.({ reason: "handover" });

    expect(GitHubServices.getReviewState).not.toHaveBeenCalled();
  });

  it("fires the end once the pull request is closed, and forgets the watch once the schedule ends", async () => {
    vi.mocked(GitHubServices.getReviewState).mockResolvedValue({
      ...QUIET,
      status: "CLOSED",
    });

    const fire = vi.fn<TriggerContext["fire"]>(async () => {});

    const activation = await ReviewWatchServices.watch(
      SCHEDULE,
      triggerContext(fire),
    );

    await vi.waitFor(() => expect(fire).toHaveBeenCalled());

    expect(fire.mock.calls[0]?.[0]).toMatchObject({
      id: "review:schedule-1:end",
      data: { kind: "end", ending: "closed" },
    });

    expect(GitHubServices.checkAccess).toHaveBeenCalledOnce();

    await activation.stop?.({ reason: "ended" });

    expect(await ReviewWatchModel.countDocuments()).toBe(0);
  });

  it("checks again later when there's no feedback", async () => {
    vi.mocked(GitHubServices.getReviewState).mockResolvedValue(QUIET);
    await createWatch();

    const fire = vi.fn<TriggerContext["fire"]>(async () => {});

    const activation = await ReviewWatchServices.watch(
      SCHEDULE,
      triggerContext(fire),
    );

    await vi.waitFor(async () => {
      const watch = await ReviewWatchModel.findOne(WATCH_KEY).lean();

      expect(watch?.nextCheckAt.getTime()).toBeGreaterThan(Date.now() + 60_000);
    });

    expect(fire).not.toHaveBeenCalled();

    await activation.stop?.({ reason: "closing" });
  });
});

describe("the GitHub App's webhook", () => {
  it("brings a watch's check forward when a reviewer comments", async () => {
    await createWatch({ nextCheckAt: new Date(Date.now() + 60 * 60_000) });

    const response = await coder.receiveEvents(
      webhooks(),
      reviewCommentDelivery(),
    );

    const watch = await ReviewWatchModel.findOne(WATCH_KEY).lean();

    expect(response.status).toBe(200);

    expect(watch?.nextCheckAt.getTime()).toBeLessThanOrEqual(
      Date.now() + REVIEW_QUIET_MS,
    );
  });

  it("refuses a review delivery signed with another secret", async () => {
    const nextCheckAt = new Date(Date.now() + 60 * 60_000);

    await createWatch({ nextCheckAt });

    const response = await coder.receiveEvents(
      webhooks(),
      reviewCommentDelivery("another-secret"),
    );

    const watch = await ReviewWatchModel.findOne(WATCH_KEY).lean();

    expect(response.status).toBe(401);
    expect(watch?.nextCheckAt).toEqual(nextCheckAt);
  });

  it("checks at once when the pull request is closed, and passes pull request events on", async () => {
    await createWatch({ nextCheckAt: new Date(Date.now() + 60 * 60_000) });

    const response = await coder.receiveEvents(
      webhooks(),
      signedDelivery("pull_request", {
        action: "closed",
        repository: {
          id: REPOSITORY.id,
          full_name: REPOSITORY.fullName,
          default_branch: REPOSITORY.defaultBranch,
        },
        pull_request: {
          number: 12,
          title: "Trim coupon codes",
          html_url: PULL_REQUEST_URL,
          draft: false,
          user: { login: "alice" },
          created_at: LONG_AGO,
          merged_at: null,
          merge_commit_sha: null,
          head: {
            ref: "agentjam/1234abcd",
            sha: "abc123",
            repo: { id: REPOSITORY.id },
          },
          base: { ref: "main" },
        },
      }),
    );

    const watch = await ReviewWatchModel.findOne(WATCH_KEY).lean();

    expect(response.status).toBeLessThan(300);
    expect(watch?.nextCheckAt.getTime()).toBeLessThanOrEqual(Date.now());
  });
});

describe("nextWatchStep", () => {
  const now = Date.parse("2026-11-24T12:00:00Z");
  const progress = { round: 0, activeAt: new Date(now) };

  it("waits for reviewers to go quiet before starting a round", () => {
    const fresh = openState(new Date(now - 30_000).toISOString());

    expect(
      nextWatchStep(
        fresh,
        pendingFeedback(fresh, new Set(), false),
        progress,
        5,
        now,
      ),
    ).toEqual({
      action: "wait",
      nextCheckAt: new Date(now - 30_000 + REVIEW_QUIET_MS),
    });

    expect(
      nextWatchStep(
        openState(),
        pendingFeedback(openState(), new Set(), false),
        progress,
        5,
        now,
      ),
    ).toEqual({ action: "round" });
  });

  it("ends once the pull request is merged, its rounds are used up, or a week passes quietly", () => {
    const none = { threads: [], reviews: [] };

    expect(nextWatchStep(MERGED, none, progress, 5, now)).toEqual({
      action: "end",
      ending: "merged",
    });

    expect(
      nextWatchStep(QUIET, none, { ...progress, round: 5 }, 5, now),
    ).toEqual({
      action: "end",
      ending: "rounds",
    });

    expect(
      nextWatchStep(
        QUIET,
        none,
        { round: 1, activeAt: new Date(now - IDLE_WATCH_MS) },
        5,
        now,
      ),
    ).toEqual({ action: "end", ending: "idle" });

    expect(nextWatchStep(QUIET, none, progress, 5, now)).toEqual({
      action: "wait",
      nextCheckAt: new Date(now + RECONCILE_INTERVAL_MS),
    });
  });
});

describe("pendingFeedback", () => {
  it("skips resolved threads, handled comments, the agent's own replies and bots", () => {
    const state = openState();
    const [first] = state.threads;

    if (first === undefined) {
      throw new Error("Expected a thread");
    }

    const withReply: ReviewState = {
      ...state,
      threads: [
        {
          ...first,
          comments: [...first.comments, comment("C3", withMarker("Done."))],
        },
      ],
      reviews: [
        ...state.reviews,
        {
          ...comment("R2", "Automated summary."),
          isBot: true,
          state: "COMMENTED",
        },
        { ...comment("R3", ""), state: "APPROVED" },
      ],
    };

    expect(pendingFeedback(withReply, new Set(["C1"]), false)).toEqual({
      threads: [],
      reviews: [state.reviews[0]],
    });

    expect(
      pendingFeedback(withReply, new Set(), true).reviews.map(({ id }) => id),
    ).toEqual(["R1", "R2"]);

    expect(REPLY_MARKER).toMatch(/^<!--.*-->$/);
  });
});
