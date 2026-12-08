import { useMemoryMongo } from "@agentjam/lib-testing";
import {
  create,
  MemoryRelay,
  TaskRejectedError,
  type Agent,
  type TriggerContext,
  type TriggerSchedule,
} from "@agentjam/sdk";
import { githubWebhooks } from "@agentjam/sdk/github";
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_NAME,
  REVIEW_PULL_REQUEST_SKILL_NAME,
} from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { database } from "../src/database/models.js";
import { PULL_REQUEST_OPENED_TRIGGER_NAME } from "../src/github/constants.js";
import { GitHubServices } from "../src/github/services.js";
import { REVIEW_FILE_PATH } from "../src/pi/constants.js";
import { CodingSandbox } from "../src/sandbox/services.js";
import { WatermarkModel } from "../src/watermarks/models.js";
import { fakeSandbox, REPOSITORY, USER } from "./fakes.js";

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

const SECRET = "webhook-secret";

const OPENED_KEY = "github:42:pull_request_opened";

const DRAFT_OPENED_KEY = "github:42:draft_pull_request_opened";

const WATERMARK_KEY = "alice/schedule-1";

const GITHUB_REPOSITORY = {
  id: REPOSITORY.id,
  full_name: REPOSITORY.fullName,
  default_branch: REPOSITORY.defaultBranch,
};

const SCHEDULE: TriggerSchedule = {
  id: "schedule-1",
  from: "alice",
  principal: "guest:alice",
  text: "Review each pull request",
  skill: REVIEW_PULL_REQUEST_SKILL_NAME,
  trigger: PULL_REQUEST_OPENED_TRIGGER_NAME,
  config: { repository: "acme/widgets" },
};

const minutesFrom = (date: Date, minutes: number) =>
  new Date(date.getTime() + minutes * 60_000);

const pullRequest = (
  number: number,
  createdAt: Date,
  { draft = false, headRepositoryId = REPOSITORY.id } = {},
) => ({
  number,
  title: `Pull request ${number}`,
  html_url: `https://github.com/acme/widgets/pull/${number}`,
  draft,
  user: { login: "octocat" },
  created_at: createdAt.toISOString(),
  merged_at: null,
  merge_commit_sha: null,
  head: {
    ref: `feature-${number}`,
    sha: `sha-${number}`,
    repo: { id: headRepositoryId },
  },
  base: { ref: "main" },
});

const delivery = (payload: object, secret = SECRET) => {
  const body = JSON.stringify(payload);
  const signature = createHmac("sha256", secret).update(body).digest("hex");

  return {
    headers: {
      "x-github-event": "pull_request",
      "x-hub-signature-256": `sha256=${signature}`,
    },
    body,
  };
};

const openedDelivery = (secret = SECRET) =>
  delivery(
    {
      action: "opened",
      repository: GITHUB_REPOSITORY,
      pull_request: pullRequest(7, new Date()),
    },
    secret,
  );

const stubGitHub = (responses: Record<string, unknown>) => {
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const body = responses[url.pathname];

    return body === undefined
      ? new Response("Not Found", { status: 404 })
      : Response.json(body);
  });
};

const triggerContext = (fire: TriggerContext["fire"]): TriggerContext => ({
  fire,
  credentials: vi.fn().mockResolvedValue("gh-test-token"),
  account: async () => undefined,
  connectionFetch: () => fetch,
  connectionConfig: async () => ({}),
});

let network: MemoryRelay;
let requester: Agent;
let coder: Agent;

useMemoryMongo(database);

beforeEach(async () => {
  vi.resetAllMocks();
  await WatermarkModel.deleteMany({});

  stubGitHub({
    "/repos/acme/widgets": GITHUB_REPOSITORY,
    "/repos/acme/widgets/pulls": [],
  });

  vi.mocked(CodingSandbox.supportsModel).mockResolvedValue(true);

  vi.mocked(CodingSandbox.boot).mockResolvedValue(
    fakeSandbox({
      [REVIEW_FILE_PATH]: { summary: "Looks right.", comments: [] },
    }) as unknown as CodingSandbox,
  );

  vi.spyOn(GitHubServices, "waitForAccess").mockResolvedValue(REPOSITORY);
  vi.spyOn(GitHubServices, "getUser").mockResolvedValue(USER);

  vi.spyOn(GitHubServices, "getPullRequest").mockResolvedValue({
    number: 7,
    url: "https://github.com/acme/widgets/pull/7",
    headBranch: "feature",
    baseBranch: "main",
  });

  vi.spyOn(GitHubServices, "listChangedLines").mockResolvedValue(new Map());

  vi.spyOn(GitHubServices, "createReview").mockResolvedValue(
    "https://github.com/acme/widgets/pull/7#pullrequestreview-1",
  );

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
  await requester.close();
  await coder.close();
});

describe("Review Pull Request on pull_request_opened", () => {
  it("reviews the pull request a signed webhook delivery names", async () => {
    const schedule = await requester.schedule(
      AGENT_NAME,
      "Review each pull request",
      {
        skill: REVIEW_PULL_REQUEST_SKILL_NAME,
        input: {},
        trigger: {
          name: PULL_REQUEST_OPENED_TRIGGER_NAME,
          config: { repository: "acme/widgets" },
        },
      },
    );

    const runs = schedule.runs()[Symbol.asyncIterator]();
    const webhooks = githubWebhooks({ secret: SECRET });

    await vi.waitFor(async () => {
      const response = await coder.receiveEvents(webhooks, openedDelivery());

      expect(response.status).toBe(200);
      expect(CodingSandbox.boot).toHaveBeenCalled();
    });

    const { value: run } = await runs.next();

    expect(run.event?.id).toBe("github:42#7");

    await run.result();

    expect(GitHubServices.createReview).toHaveBeenCalledWith(
      "gh-test-token",
      { owner: "acme", name: "widgets" },
      7,
      expect.objectContaining({ body: "Looks right." }),
    );

    await schedule.end();
  });

  it("refuses a webhook delivery signed with another secret", async () => {
    const response = await coder.receiveEvents(
      githubWebhooks({ secret: SECRET }),
      openedDelivery("another-secret"),
    );

    expect(response.status).toBe(401);
  });

  it("refuses a one-off review without a pull request", async () => {
    await expect(
      requester.propose(AGENT_NAME, "Review the latest pull request", {
        skill: REVIEW_PULL_REQUEST_SKILL_NAME,
        input: {},
      }),
    ).rejects.toThrow(TaskRejectedError);
  });

  it("refuses a schedule that names the pull request itself", async () => {
    await expect(
      requester.schedule(AGENT_NAME, "Review each pull request", {
        skill: REVIEW_PULL_REQUEST_SKILL_NAME,
        input: { repository: "acme/widgets", pullRequest: 7 },
        trigger: {
          name: PULL_REQUEST_OPENED_TRIGGER_NAME,
          config: { repository: "acme/widgets" },
        },
      }),
    ).rejects.toThrow("leave repository and pullRequest out");
  });

  it("refuses a schedule that reviews forks, and doesn't offer the option", async () => {
    await expect(
      requester.schedule(AGENT_NAME, "Review each pull request", {
        skill: REVIEW_PULL_REQUEST_SKILL_NAME,
        input: {},
        trigger: {
          name: PULL_REQUEST_OPENED_TRIGGER_NAME,
          config: { repository: "acme/widgets", includeForks: true },
        },
      }),
    ).rejects.toThrow("forks can't be reviewed");

    const { config } = GitHubServices.pullRequestOpenedTrigger();

    expect(Object.keys(config.properties as object)).toEqual([
      "repository",
      "includeDrafts",
      "pollIntervalMinutes",
    ]);
  });

  it("refuses to review on a cron", async () => {
    await expect(
      requester.schedule(AGENT_NAME, "Review pull request 7 weekly", {
        skill: REVIEW_PULL_REQUEST_SKILL_NAME,
        input: { repository: "acme/widgets", pullRequest: 7 },
        cron: { expression: "0 9 * * 1" },
      }),
    ).rejects.toThrow("runs only as a one-off task or a triggered schedule");
  });
});

describe("pull_request_opened trigger", () => {
  it("fires pull requests the webhook missed in order from the watermark stored in MongoDB", async () => {
    const since = new Date("2026-11-01T12:00:00Z");

    await WatermarkModel.create({
      _id: WATERMARK_KEY,
      watermark: { since: since.toISOString(), etag: null },
      updatedAt: since,
    });

    stubGitHub({
      "/repos/acme/widgets": GITHUB_REPOSITORY,
      "/repos/acme/widgets/pulls": [
        pullRequest(5, minutesFrom(since, 4), { headRepositoryId: 99 }),
        pullRequest(4, minutesFrom(since, 3), { draft: true }),
        pullRequest(3, minutesFrom(since, 2)),
        pullRequest(2, minutesFrom(since, 1)),
        pullRequest(1, minutesFrom(since, -1)),
      ],
    });

    const fire = vi.fn<TriggerContext["fire"]>(async () => {});

    const activation =
      await GitHubServices.pullRequestOpenedTrigger().onScheduleActive(
        SCHEDULE,
        triggerContext(fire),
      );

    expect(activation?.eventKeys).toEqual([OPENED_KEY]);

    await vi.waitFor(() => expect(fire).toHaveBeenCalledTimes(2));

    expect(fire.mock.calls.map(([event]) => event.id)).toEqual([
      "github:42#2",
      "github:42#3",
    ]);

    expect(fire.mock.calls[0]?.[0].data).toMatchObject({
      repository: "acme/widgets",
      number: 2,
      headSha: "sha-2",
      fork: false,
    });

    await vi.waitFor(async () => {
      const stored = await WatermarkModel.findById(WATERMARK_KEY).lean();

      expect(stored?.watermark.since).toBe(minutesFrom(since, 2).toISOString());
    });

    await activation?.stop?.({ reason: "handover" });
  });

  it("subscribes to drafts with includeDrafts", async () => {
    const activation =
      await GitHubServices.pullRequestOpenedTrigger().onScheduleActive(
        {
          ...SCHEDULE,
          config: { repository: "acme/widgets", includeDrafts: true },
        },
        triggerContext(vi.fn()),
      );

    expect(activation?.eventKeys).toEqual([OPENED_KEY, DRAFT_OPENED_KEY]);

    await activation?.stop?.({ reason: "closing" });
  });

  it("polls every 5 minutes unless the schedule sets another interval", async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");

    const activation =
      await GitHubServices.pullRequestOpenedTrigger().onScheduleActive(
        SCHEDULE,
        triggerContext(vi.fn()),
      );

    await vi.waitFor(() =>
      expect(setTimeoutSpy).toHaveBeenCalledWith(
        expect.any(Function),
        5 * 60_000,
      ),
    );

    await activation?.stop?.({ reason: "ended" });
  });

  it("fails when the schedule's account can't read the repository", async () => {
    stubGitHub({});

    await expect(
      GitHubServices.pullRequestOpenedTrigger().onScheduleActive(
        SCHEDULE,
        triggerContext(vi.fn()),
      ),
    ).rejects.toThrow("can't read acme/widgets");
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
