import { createHash, createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CredentialSource,
  IncomingTask,
  OutgoingTask,
  Relay,
  SourceRequest,
  Trigger,
  TriggerActivation,
  TriggerContext,
  TriggerEvent,
  TriggerSchedule,
} from "../src/index.js";
import {
  AgentJamError,
  connect,
  MemoryRelay,
  MemoryWatermarkStore,
} from "../src/index.js";
import { githubTriggers, githubWebhooks } from "../src/platforms/github.js";
import { drain, expectEventsParsed, launch } from "./helpers.js";
import { ScriptedRelay } from "./scriptedRelay.js";

const secret = "webhook-secret";

const start = new Date("2026-03-02T09:00:00.000Z");

const minuteMs = 60_000;

const repository = { id: 42, full_name: "acme/shop", default_branch: "main" };

type PullRequest = ReturnType<typeof pullRequestOf>;

type IssueEvent = ReturnType<typeof issueEventOf>;

const minutesIn = (minutes: number) =>
  new Date(start.getTime() + minutes * minuteMs).toISOString();

const pullRequestOf = (
  number: number,
  createdMinutes: number,
  overrides: Record<string, unknown> = {},
) => ({
  number,
  title: `Change ${number}`,
  html_url: `https://github.com/acme/shop/pull/${number}`,
  draft: false,
  user: { login: "carol" },
  created_at: minutesIn(createdMinutes),
  merged_at: null as string | null,
  merge_commit_sha: null as string | null,
  head: { ref: `change-${number}`, sha: `sha-${number}`, repo: { id: 42 } },
  base: { ref: "main" },
  ...overrides,
});

const mergedPullRequestOf = (number: number, mergedMinutes: number) =>
  pullRequestOf(number, -60, {
    merged_at: minutesIn(mergedMinutes),
    merge_commit_sha: `merge-${number}`,
  });

const issueEventOf = (
  id: number,
  createdMinutes: number,
  overrides: Record<string, unknown> = {},
) => ({
  id,
  event: "assigned",
  created_at: minutesIn(createdMinutes),
  issue: {
    number: 12,
    title: "Checkout fails",
    html_url: "https://github.com/acme/shop/issues/12",
  },
  assignee: { login: "Factory-Bot" },
  ...overrides,
});

const etagOf = (body: unknown) =>
  `"${createHash("sha1").update(JSON.stringify(body)).digest("hex")}"`;

/** Answers `body` with its ETag, or 304 when the request already has it. */
const answerConditionally = (body: unknown, headers: Headers) => {
  const etag = etagOf(body);
  if (headers.get("if-none-match") === etag) {
    return new Response(null, { status: 304 });
  }

  return Response.json(body, { headers: { etag } });
};

/** A GitHub API for the acme/shop repository that pages its issue events and answers 304 to a matching ETag. */
const fakeGitHub = () => {
  const state = {
    open: [] as PullRequest[],
    closed: [] as PullRequest[],
    issueEvents: [] as IssueEvent[],
    requests: [] as { url: URL; headers: Headers; status: number }[],
  };

  const listIssueEvents = (url: URL) => {
    const page = Number(url.searchParams.get("page"));
    const size = Number(url.searchParams.get("per_page"));
    const newestFirst = state.issueEvents.toSorted(
      (first, second) => second.id - first.id,
    );

    return newestFirst.slice((page - 1) * size, page * size);
  };

  const route = (url: URL, headers: Headers) => {
    switch (url.pathname) {
      case "/repos/acme/shop":
        return Response.json(repository);

      case "/repos/acme/shop/pulls":
        return answerConditionally(
          url.searchParams.get("state") === "open" ? state.open : state.closed,
          headers,
        );

      case "/repos/acme/shop/issues/events":
        return answerConditionally(listIssueEvents(url), headers);

      default:
        return new Response("Not Found", { status: 404 });
    }
  };

  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const headers = new Headers(init?.headers);
    const response = route(url, headers);
    state.requests.push({ url, headers, status: response.status });

    return response;
  });

  const requestsTo = (pathname: string) =>
    state.requests.filter(({ url }) => url.pathname === pathname);

  return { ...state, fetch, requestsTo };
};

/** Signs a `pull_request` delivery as GitHub would. */
const delivered = (
  payload: Record<string, unknown>,
  event = "pull_request",
  signingSecret = secret,
): SourceRequest => {
  const body = JSON.stringify(payload);
  const digest = createHmac("sha256", signingSecret).update(body).digest("hex");

  return {
    headers: {
      "x-github-event": event,
      "x-github-delivery": "d1",
      "x-hub-signature-256": `sha256=${digest}`,
    },
    body,
  };
};

const deliveryOf = (action: string, pullRequest: PullRequest) => ({
  action,
  repository,
  pull_request: pullRequest,
});

/** Receives `request`, leaving out the webhook event every delivery also carries, which its own tests cover. */
const receive = async (request: SourceRequest) => {
  const delivery = await githubWebhooks({ secret }).receive(request);
  const events = delivery.events.filter(
    (read) =>
      read.type !== "event" || !read.event.id.startsWith("github:delivery:"),
  );

  return { ...delivery, events };
};

const scheduleOf = (
  event: string,
  config: Record<string, unknown>,
): TriggerSchedule => ({
  id: "s1",
  from: "alice",
  principal: "guest:alice",
  text: "Review each pull request",
  skill: "review",
  trigger: event,
  config,
});

const githubAccount: CredentialSource = {
  provider: "github",
  scopes: ["repo"],
  authorize: async () => undefined,
  token: async () => "gho_token",
  account: async () => ({ id: "1001" }),
  release: async () => {},
  watch: () => () => {},
};

const contextOf = (fired: TriggerEvent[]): TriggerContext => ({
  fire: async (event) => {
    fired.push(event);
  },
  credentials: (async (connection: CredentialSource) =>
    connection.token({
      requester: "alice",
      id: "s1",
    })) as TriggerContext["credentials"],
  account: async () => undefined,
  connectionFetch: () => fetch,
  connectionConfig: async () => ({}),
});

const settle = () => vi.advanceTimersByTimeAsync(0);

const activations: TriggerActivation[] = [];

/** Activates `trigger` for a schedule configured with `config`, stopping it after the test. */
const activate = async (
  trigger: Trigger,
  config: Record<string, unknown>,
  context: TriggerContext,
): Promise<TriggerActivation> => {
  const activation =
    (await trigger.onScheduleActive(scheduleOf("event", config), context)) ??
    {};
  activations.push(activation);
  await settle();

  return activation;
};

let github: ReturnType<typeof fakeGitHub>;

beforeEach(() => {
  vi.useFakeTimers({ now: start });
  github = fakeGitHub();
  vi.stubGlobal("fetch", github.fetch);
});

afterEach(async () => {
  await Promise.all(
    activations
      .splice(0)
      .map(async ({ stop }) => stop?.({ reason: "closing" })),
  );
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("githubWebhooks", () => {
  it.each([
    [
      "a wrong signature",
      delivered(deliveryOf("opened", pullRequestOf(7, 1)), "pull_request", "x"),
    ],
    [
      "no signature",
      { headers: { "x-github-event": "pull_request" }, body: "{}" },
    ],
  ])("refuses %s", async (_case, request) => {
    await expect(receive(request)).resolves.toEqual({
      response: { status: 401, body: "Invalid GitHub signature" },
      events: [],
    });
  });

  it("reads an opened pull request under its repository's key", async () => {
    const opened = deliveryOf("opened", pullRequestOf(7, 1));

    const { response, events } = await receive(delivered(opened));

    expect(response).toEqual({ status: 200 });
    expect(events).toEqual([
      {
        type: "event",
        eventKeys: ["github:42:pull_request_opened"],
        event: {
          id: "github:42#7",
          summary: "Pull request #7 opened in acme/shop: Change 7",
          data: {
            repository: "acme/shop",
            repositoryId: 42,
            number: 7,
            title: "Change 7",
            url: "https://github.com/acme/shop/pull/7",
            author: "carol",
            draft: false,
            fork: false,
            baseBranch: "main",
            headBranch: "change-7",
            headSha: "sha-7",
          },
        },
      },
    ]);
  });

  it("reads an opened draft under the draft key, and the same id once it's ready", async () => {
    const draft = pullRequestOf(7, 1, { draft: true });

    const [opened] = (await receive(delivered(deliveryOf("opened", draft))))
      .events;
    const [ready] = (
      await receive(
        delivered(deliveryOf("ready_for_review", { ...draft, draft: false })),
      )
    ).events;

    expect(opened).toMatchObject({
      eventKeys: ["github:42:draft_pull_request_opened"],
      event: { id: "github:42#7" },
    });
    expect(ready).toMatchObject({
      eventKeys: ["github:42:pull_request_opened"],
      event: { id: "github:42#7" },
    });
  });

  it("reads a pull request from a fork, or a deleted fork, under the fork key", async () => {
    const fork = pullRequestOf(7, 1, {
      head: { ref: "patch", sha: "sha-7", repo: { id: 99 } },
    });

    const deleted = pullRequestOf(8, 1, {
      head: { ref: "patch", sha: "sha-8", repo: null },
    });

    const events = await Promise.all(
      [fork, deleted].map(async (pullRequest) => {
        const delivery = delivered(deliveryOf("opened", pullRequest));
        return (await receive(delivery)).events;
      }),
    );

    expect(events).toMatchObject([
      [{ eventKeys: ["github:42:fork_pull_request_opened"] }],
      [{ eventKeys: ["github:42:fork_pull_request_opened"] }],
    ]);
    await expectEventsParsed(
      githubTriggers(githubAccount).pull_request_opened,
      events.flat(),
    );
  });

  it("reads a merged pull request under its base branch's key", async () => {
    const merged = pullRequestOf(7, 1, {
      merged_at: minutesIn(5),
      merge_commit_sha: "merge-7",
    });

    const { events } = await receive(delivered(deliveryOf("closed", merged)));

    expect(events).toEqual([
      {
        type: "event",
        eventKeys: ["github:42:pull_request_merged:main"],
        event: {
          id: "github:42#7:merged",
          summary: "Pull request #7 merged into main in acme/shop: Change 7",
          data: expect.objectContaining({
            number: 7,
            mergedAt: minutesIn(5),
            mergeCommitSha: "merge-7",
          }),
        },
      },
    ]);
  });

  it("reads a pull request's webhook event alongside its trigger's event", async () => {
    const opened = delivered(deliveryOf("opened", pullRequestOf(7, 1)));

    const { events } = await githubWebhooks({ secret }).receive(opened);

    expect(
      events.map((read) => read.type === "event" && read.eventKeys),
    ).toEqual([
      ["github:42:pull_request_opened"],
      ["github:42:pull_request", "github:42:pull_request.opened"],
    ]);
  });

  it("reads no events from a pull_request delivery without a pull request", async () => {
    await expect(receive(delivered({ action: "opened" }))).resolves.toEqual({
      response: { status: 200 },
      events: [],
    });
  });

  it.each([
    ["a closed pull request that wasn't merged", "pull_request", "closed", {}],
    [
      "a draft marked ready that's still a draft",
      "pull_request",
      "ready_for_review",
      { draft: true },
    ],
    ["another action", "pull_request", "edited", {}],
    ["another event", "issues", "opened", {}],
    [
      "a merge into a branch too long for an event key",
      "pull_request",
      "closed",
      { merged_at: minutesIn(5), base: { ref: "b".repeat(230) } },
    ],
  ])("reads no events from %s", async (_case, event, action, overrides) => {
    const delivery = deliveryOf(action, pullRequestOf(7, 1, overrides));

    const { response, events } = await receive(delivered(delivery, event));

    expect(response).toEqual({ status: 200 });
    expect(events).toEqual([]);
  });
});

describe("pull_request_opened", () => {
  it.each([
    [{}, ["github:42:pull_request_opened"]],
    [
      { includeDrafts: true },
      ["github:42:pull_request_opened", "github:42:draft_pull_request_opened"],
    ],
    [
      { includeDrafts: true, includeForks: true },
      [
        "github:42:pull_request_opened",
        "github:42:draft_pull_request_opened",
        "github:42:fork_pull_request_opened",
        "github:42:fork_draft_pull_request_opened",
      ],
    ],
  ])("subscribes a schedule configured %o to %o", async (config, keys) => {
    const triggers = githubTriggers(githubAccount);

    const activation = await activate(
      triggers.pull_request_opened,
      { repository: "acme/shop", ...config },
      contextOf([]),
    );

    expect(activation.eventKeys).toEqual(keys);
  });

  it("fires the pull requests opened since the schedule started, oldest first, skipping drafts and forks", async () => {
    const fired: TriggerEvent[] = [];
    github.open.push(pullRequestOf(1, -5));
    await activate(
      githubTriggers(githubAccount).pull_request_opened,
      { repository: "acme/shop" },
      contextOf(fired),
    );

    github.open.unshift(
      pullRequestOf(5, 1, { head: { ref: "x", sha: "s", repo: { id: 9 } } }),
      pullRequestOf(4, 1, { draft: true }),
      pullRequestOf(3, 1),
      pullRequestOf(2, 0.5),
    );

    await vi.advanceTimersByTimeAsync(2 * minuteMs);

    expect(fired.map(({ id }) => id)).toEqual(["github:42#2", "github:42#3"]);
    await expectEventsParsed(
      githubTriggers(githubAccount).pull_request_opened,
      fired,
    );
  });

  it("fires the same events a webhook delivers", async () => {
    const fired: TriggerEvent[] = [];
    const pullRequest = pullRequestOf(7, 1);
    await activate(
      githubTriggers(githubAccount).pull_request_opened,
      { repository: "acme/shop" },
      contextOf(fired),
    );

    github.open.push(pullRequest);
    await vi.advanceTimersByTimeAsync(2 * minuteMs);
    const { events } = await receive(
      delivered(deliveryOf("opened", pullRequest)),
    );

    expect(
      events.map((event) => event.type === "event" && event.event),
    ).toEqual(fired);
  });

  it("asks with the last answer's ETag, so an unchanged list fires nothing", async () => {
    const fired: TriggerEvent[] = [];
    await activate(
      githubTriggers(githubAccount, { pollIntervalMinutes: 5 })
        .pull_request_opened,
      { repository: "acme/shop" },
      contextOf(fired),
    );

    await vi.advanceTimersByTimeAsync(5 * minuteMs);

    const polls = github.requestsTo("/repos/acme/shop/pulls");
    expect(polls.map(({ headers }) => headers.get("if-none-match"))).toEqual([
      null,
      etagOf([]),
    ]);
    expect(polls.map(({ status }) => status)).toEqual([200, 304]);
    expect(fired).toEqual([]);
  });

  it("refuses a repository the schedule's account can't read", async () => {
    const triggers = githubTriggers(githubAccount);

    await expect(
      triggers.pull_request_opened.onScheduleActive(
        scheduleOf("pull_request_opened", { repository: "acme/secret" }),
        contextOf([]),
      ),
    ).rejects.toThrow(
      new AgentJamError(
        "The schedule's GitHub account can't read acme/secret, so it can't be watched",
      ),
    );
  });

  it("reports a failed poll and tries again at the next interval", async () => {
    const onError = vi.fn<(error: unknown) => void>();
    const fired: TriggerEvent[] = [];
    github.fetch.mockImplementationOnce(async () => Response.json(repository));
    github.fetch.mockImplementationOnce(
      async () => new Response("Bad credentials", { status: 401 }),
    );

    await activate(
      githubTriggers(githubAccount, { onError }).pull_request_opened,
      { repository: "acme/shop", pollIntervalMinutes: 1 },
      contextOf(fired),
    );

    github.open.push(pullRequestOf(7, 0.5));
    await vi.advanceTimersByTimeAsync(minuteMs);

    const [failure] = onError.mock.lastCall ?? [];
    expect(failure).toBeInstanceOf(AgentJamError);
    expect(failure).toHaveProperty(
      "message",
      "Couldn't check acme/shop for opened pull requests: GitHub answered 401 for /repos/acme/shop/pulls?state=open&sort=created&direction=desc&per_page=50: Bad credentials",
    );
    expect(fired.map(({ id }) => id)).toEqual(["github:42#7"]);
  });
});

describe("pull_request_merged", () => {
  it("subscribes to merges into the default branch, or the configured one", async () => {
    const triggers = githubTriggers(githubAccount);

    const byDefault = await activate(
      triggers.pull_request_merged,
      { repository: "acme/shop" },
      contextOf([]),
    );

    const released = await activate(
      triggers.pull_request_merged,
      { repository: "acme/shop", branch: "release" },
      contextOf([]),
    );

    expect([byDefault.eventKeys, released.eventKeys]).toEqual([
      ["github:42:pull_request_merged:main"],
      ["github:42:pull_request_merged:release"],
    ]);
    expect(
      github
        .requestsTo("/repos/acme/shop/pulls")
        .map(({ url }) => url.searchParams.get("base")),
    ).toEqual(["main", "release"]);
  });

  it("fires the pull requests merged since the schedule started, in merge order", async () => {
    const fired: TriggerEvent[] = [];
    github.closed.push(mergedPullRequestOf(1, -1), pullRequestOf(2, -30));
    await activate(
      githubTriggers(githubAccount).pull_request_merged,
      { repository: "acme/shop" },
      contextOf(fired),
    );

    github.closed.unshift(
      mergedPullRequestOf(4, 1.5),
      mergedPullRequestOf(3, 1),
    );

    await vi.advanceTimersByTimeAsync(2 * minuteMs);

    expect(fired.map(({ id }) => id)).toEqual([
      "github:42#3:merged",
      "github:42#4:merged",
    ]);
    await expectEventsParsed(
      githubTriggers(githubAccount).pull_request_merged,
      fired,
    );
  });

  it("fires the same events a webhook delivers", async () => {
    const fired: TriggerEvent[] = [];
    await activate(
      githubTriggers(githubAccount).pull_request_merged,
      { repository: "acme/shop" },
      contextOf(fired),
    );

    github.closed.push(mergedPullRequestOf(7, 1));
    await vi.advanceTimersByTimeAsync(2 * minuteMs);
    const { events } = await receive(
      delivered(deliveryOf("closed", mergedPullRequestOf(7, 1))),
    );

    expect(
      events.map((event) => event.type === "event" && event.event),
    ).toEqual(fired);
  });
});

describe("issue_assigned", () => {
  const assigned = { repository: "acme/shop", assignee: "factory-bot" };

  it("fires assignments to the user and labels with the label made since the schedule started, leaving out pull requests", async () => {
    const fired: TriggerEvent[] = [];
    github.issueEvents.push(issueEventOf(1, -1));
    const activation = await activate(
      githubTriggers(githubAccount).issue_assigned,
      { ...assigned, label: "Factory" },
      contextOf(fired),
    );

    github.issueEvents.push(
      issueEventOf(2, 0.2),
      issueEventOf(3, 0.4, { assignee: { login: "someone" } }),
      issueEventOf(4, 0.6, { event: "labeled", label: { name: "factory" } }),
      issueEventOf(5, 0.8, {
        issue: { number: 13, title: "PR", html_url: "", pull_request: {} },
      }),
      issueEventOf(6, 0.9, { event: "closed" }),
    );

    await vi.advanceTimersByTimeAsync(2 * minuteMs);

    expect(activation.eventKeys).toBeUndefined();
    expect(fired).toEqual([
      {
        id: "github:42#12@2",
        summary:
          "Issue #12 in acme/shop assigned to Factory-Bot: Checkout fails",
        data: {
          repository: "acme/shop",
          repositoryId: 42,
          number: 12,
          title: "Checkout fails",
          url: "https://github.com/acme/shop/issues/12",
          action: "assigned",
          assignee: "Factory-Bot",
        },
      },
      expect.objectContaining({
        id: "github:42#12@4",
        data: expect.objectContaining({ action: "labeled", label: "factory" }),
      }),
    ]);
    await expectEventsParsed(
      githubTriggers(githubAccount).issue_assigned,
      fired,
    );
  });

  it("reads only the newest page for a new schedule, then pages back to the cursor", async () => {
    const fired: TriggerEvent[] = [];
    github.issueEvents.push(
      ...Array.from({ length: 150 }, (_, index) => issueEventOf(index + 1, -1)),
    );

    await activate(
      githubTriggers(githubAccount).issue_assigned,
      assigned,
      contextOf(fired),
    );

    github.issueEvents.push(
      ...Array.from({ length: 120 }, (_, index) =>
        issueEventOf(index + 151, 1),
      ),
    );

    await vi.advanceTimersByTimeAsync(2 * minuteMs);

    const pages = github
      .requestsTo("/repos/acme/shop/issues/events")
      .map(({ url }) => url.searchParams.get("page"));
    expect(pages).toEqual(["1", "1", "2"]);
    expect(fired).toHaveLength(120);
    expect(fired.at(0)?.id).toBe("github:42#12@151");
  });

  it("asks with the newest page's ETag, so no new events cost nothing", async () => {
    await activate(
      githubTriggers(githubAccount).issue_assigned,
      assigned,
      contextOf([]),
    );

    await vi.advanceTimersByTimeAsync(2 * minuteMs);

    const etags = github
      .requestsTo("/repos/acme/shop/issues/events")
      .map(({ headers }) => headers.get("if-none-match"));
    expect(etags).toEqual([null, etagOf([])]);
  });

  it("refuses a schedule with neither an assignee nor a label", async () => {
    await expect(
      githubTriggers(githubAccount).issue_assigned.onScheduleActive(
        scheduleOf("issue_assigned", { repository: "acme/shop" }),
        contextOf([]),
      ),
    ).rejects.toThrow("needs an assignee, a label or both");
  });
});

describe("watermarks", () => {
  it("resume where the last activation left off, with its ETag", async () => {
    const watermarks = new MemoryWatermarkStore();
    const triggers = githubTriggers(githubAccount, { watermarks });
    const before: TriggerEvent[] = [];
    const after: TriggerEvent[] = [];
    const first = await activate(
      triggers.pull_request_opened,
      { repository: "acme/shop" },
      contextOf(before),
    );

    github.open.push(pullRequestOf(1, 1));
    await vi.advanceTimersByTimeAsync(2 * minuteMs);
    await first.stop?.({ reason: "handover" });

    github.open.unshift(pullRequestOf(2, 3));
    vi.setSystemTime(minutesIn(10));
    await activate(
      triggers.pull_request_opened,
      { repository: "acme/shop" },
      contextOf(after),
    );

    expect(before.map(({ id }) => id)).toEqual(["github:42#1"]);
    expect(after.map(({ id }) => id)).toEqual(["github:42#2"]);
    await expect(watermarks.get("alice/s1")).resolves.toEqual({
      since: minutesIn(3),
      etag: etagOf(github.open),
    });
  });

  it("aren't advanced by a session that stopped while it fired", async () => {
    const watermarks = new MemoryWatermarkStore();
    const firing = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const context = {
      ...contextOf([]),
      fire: async () => {
        firing.resolve();
        await released.promise;
      },
    };

    github.open.push(pullRequestOf(1, 1));
    vi.setSystemTime(minutesIn(-1));

    const activation = await activate(
      githubTriggers(githubAccount, { watermarks }).pull_request_opened,
      { repository: "acme/shop" },
      context,
    );

    await firing.promise;
    await activation.stop?.({ reason: "ended" });
    released.resolve();
    await settle();

    await expect(watermarks.get("alice/s1")).resolves.toEqual({
      since: minutesIn(-1),
      etag: null,
    });
  });
});

/** The options of a "reviewer" agent that reviews each pull request `triggers` opens, recording its runs in `executed`. */
const reviewerOptions = (
  relay: Relay,
  triggers: ReturnType<typeof githubTriggers>,
  executed: IncomingTask[],
) => ({
  name: "reviewer",
  network: relay,
  skills: [
    {
      name: "review",
      description: "Reviews pull requests",
      triggers: { pull_request_opened: triggers.pull_request_opened },
      connections: [githubAccount],
    },
  ],
  onTask: (task: IncomingTask) => {
    executed.push(task);
    return `Reviewed ${String(task.event?.data?.number)}`;
  },
});

/** Has "alice" schedule a review of each pull request opened in acme/shop, and reads its runs in the background. */
const scheduleReview = async (relay: Relay) => {
  const alice = await launch({ name: "alice", network: relay });
  const schedule = await alice.schedule("reviewer", "Review each change", {
    skill: "review",
    trigger: {
      name: "pull_request_opened",
      config: { repository: "acme/shop" },
    },
  });

  const runs: OutgoingTask[] = [];
  void drain(schedule.runs(), runs);
  await settle();

  return { schedule, runs };
};

describe("a GitHub agent", () => {
  it("runs a schedule once for a pull request both the webhook and the poll see", async () => {
    const relay = new MemoryRelay();
    const executed: IncomingTask[] = [];
    const reviewer = await launch(
      reviewerOptions(relay, githubTriggers(githubAccount), executed),
    );

    const { runs } = await scheduleReview(relay);
    const pullRequest = pullRequestOf(7, 1);

    github.open.push(pullRequest);
    const response = await reviewer.receiveEvents(
      githubWebhooks({ secret }),
      delivered(deliveryOf("opened", pullRequest)),
    );

    await vi.advanceTimersByTimeAsync(2 * minuteMs);

    expect(response).toEqual({ status: 200 });
    expect(github.requestsTo("/repos/acme/shop/pulls")).toHaveLength(2);
    expect(runs.map(({ event }) => event)).toEqual([
      {
        id: "github:42#7",
        summary: "Pull request #7 opened in acme/shop: Change 7",
      },
    ]);
    expect(executed.map(({ event }) => event?.data?.headSha)).toEqual([
      "sha-7",
    ]);

    await reviewer.close();
  });

  it("hands a schedule's watermark to the session that takes it over", async () => {
    const relay = new ScriptedRelay();
    const executed: IncomingTask[] = [];
    const watermarks = new MemoryWatermarkStore();
    const options = reviewerOptions(
      relay,
      githubTriggers(githubAccount, { watermarks }),
      executed,
    );

    const first = await launch(options);
    const { schedule, runs } = await scheduleReview(relay);
    github.open.push(pullRequestOf(1, 1));
    await vi.advanceTimersByTimeAsync(2 * minuteMs);
    const handedEtag = etagOf(github.open);

    const second = await connect(options);
    await first.close();
    relay.handOverWatch("alice", schedule.id, { to: 0 });
    await settle();
    github.open.unshift(pullRequestOf(2, 3));
    await vi.advanceTimersByTimeAsync(2 * minuteMs);

    const etags = github
      .requestsTo("/repos/acme/shop/pulls")
      .map(({ headers }) => headers.get("if-none-match"));
    expect(etags).toEqual([null, etagOf([]), handedEtag, handedEtag]);
    expect(runs.map(({ event }) => event?.id)).toEqual([
      "github:42#1",
      "github:42#2",
    ]);

    await second.close();
  });
});
