import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CredentialSource,
  IncomingTask,
  JsonObject,
  OutgoingTask,
  SourceRequest,
  Trigger,
  TriggerContext,
  TriggerEvent,
  TriggerSchedule,
} from "../src/index.js";
import { AgentJamError, MemoryRelay } from "../src/index.js";
import type { GitHubEventData } from "../src/platforms/github.js";
import {
  githubTriggers,
  githubWebhooks,
  readGitHubEvent,
} from "../src/platforms/github.js";
import { drain, expectEventsParsed, launch, sleep } from "./helpers.js";

const secret = "webhook-secret";

const maxDataBytes = 64 * 1024;

const repository = {
  id: 42,
  full_name: "acme/shop",
  default_branch: "main",
  url: "https://api.github.com/repos/acme/shop",
};

const sender = { login: "carol", url: "https://api.github.com/users/carol" };

const commentUrl = "https://api.github.com/repos/acme/shop/issues/comments/99";

const compareUrl = "https://api.github.com/repos/acme/shop/compare/a1...b2";

const repositoryEvents = [
  "commit_comment",
  "create",
  "delete",
  "fork",
  "gollum",
  "issue_comment",
  "issue_dependencies",
  "issue_relates_to",
  "issues",
  "label",
  "merge_group",
  "milestone",
  "public",
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
  "pull_request_review_thread",
  "push",
  "release",
  "repository",
  "repository_dispatch",
  "star",
  "sub_issues",
  "watch",
  "workflow_dispatch",
  "workflow_job",
  "workflow_run",
];

const polledTriggers = [
  "pull_request_opened",
  "pull_request_merged",
  "issue_assigned",
];

const issueOf = (overrides: JsonObject = {}) => ({
  number: 12,
  title: "Checkout fails",
  url: "https://api.github.com/repos/acme/shop/issues/12",
  body: "It fails",
  ...overrides,
});

const commentOf = (overrides: JsonObject = {}) => ({
  id: 99,
  url: commentUrl,
  body: "Same here",
  ...overrides,
});

const commitOf = (index: number) => ({
  id: `sha-${index}`,
  message: `Change ${index} `.repeat(20),
  url: `https://github.com/acme/shop/commit/sha-${index}`,
});

const commentPayload = (overrides: JsonObject = {}) => ({
  action: "created",
  issue: issueOf(),
  comment: commentOf(),
  repository,
  sender,
  ...overrides,
});

/** A comment edit whose comment and old body together are far over the limit, while each other field is small. */
const oversizedEdit = () =>
  commentPayload({
    action: "edited",
    comment: commentOf({ body: "x".repeat(90_000) }),
    changes: { body: { from: "z".repeat(80_000) } },
  });

const oversizedPush = () => ({
  ref: "refs/heads/main",
  before: "a1",
  after: "b2",
  commits: Array.from({ length: 400 }, (_, index) => commitOf(index)),
  head_commit: commitOf(399),
  repository,
  sender,
});

const computeBytes = (value: unknown) =>
  Buffer.byteLength(JSON.stringify(value));

/** Signs a delivery of `event` as GitHub would. */
const delivered = (
  event: string,
  payload: JsonObject,
  delivery: string | null = "d1",
): SourceRequest => {
  const body = JSON.stringify(payload);
  const digest = createHmac("sha256", secret).update(body).digest("hex");

  return {
    headers: {
      "x-github-event": event,
      ...(delivery === null ? {} : { "x-github-delivery": delivery }),
      "x-hub-signature-256": `sha256=${digest}`,
    },
    body,
  };
};

/** The webhook events GitHub delivered, leaving out the pull request triggers' own events. */
const readEvents = async (
  event: string,
  payload: JsonObject,
  delivery?: string | null,
) => {
  const { events } = await githubWebhooks({ secret }).receive(
    delivered(event, payload, delivery),
  );

  return events.filter(
    (read) =>
      read.type === "event" && read.event.id.startsWith("github:delivery:"),
  );
};

const readEvent = async (event: string, payload: JsonObject) => {
  const [read] = await readEvents(event, payload);
  if (read?.type !== "event") throw new Error(`No ${event} event was read`);

  return read.event;
};

/** A GitHub API that knows the acme/shop repository, the acme account, comment 99 and one compare. */
const fakeGitHub = () => {
  const requests: { url: URL; headers: Headers }[] = [];
  const restComment = commentOf({ body: "x".repeat(90_000), node_id: "IC_1" });
  const compared = { commits: [{ sha: "sha-1" }, { sha: "sha-2" }] };

  const route = (url: URL) => {
    switch (url.pathname) {
      case "/repos/acme/shop":
        return Response.json(repository);

      case "/users/acme":
        return Response.json({ id: 7, login: "acme" });

      case "/repos/acme/shop/issues/comments/99":
        return Response.json(restComment);

      case "/repos/acme/shop/compare/a1...b2":
        return Response.json(compared);

      default:
        return new Response("Not Found", { status: 404 });
    }
  };

  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    requests.push({ url, headers: new Headers(init?.headers) });

    return route(url);
  });

  return { requests, restComment, compared, fetch };
};

const githubAccount: CredentialSource = {
  provider: "github",
  scopes: ["repo"],
  authorize: async () => undefined,
  token: async () => "gho_token",
  account: async () => ({ id: "1001" }),
  release: async () => {},
  watch: () => () => {},
};

const scheduleOf = (
  trigger: string,
  config: Record<string, unknown>,
): TriggerSchedule => ({
  id: "s1",
  from: "alice",
  principal: "guest:alice",
  text: "Answer each comment",
  skill: "triage",
  trigger,
  config,
});

const context: TriggerContext = {
  fire: async () => {},
  credentials: (async (connection: CredentialSource) =>
    connection.token({
      requester: "alice",
      id: "s1",
    })) as TriggerContext["credentials"],
  account: async () => undefined,
  connectionFetch: () => fetch,
  connectionConfig: async () => ({}),
};

const activate = async (name: string, config: Record<string, unknown>) => {
  const triggers: Record<string, Trigger> = githubTriggers(githubAccount);
  const trigger = triggers[name];
  if (!trigger) throw new Error(`No ${name} trigger`);

  return trigger.onScheduleActive(scheduleOf(name, config), context);
};

const taskOf = (event: TriggerEvent | undefined) =>
  ({
    event: event && { data: {}, ...event },
    credentials: (async (connection: CredentialSource) =>
      connection.token({
        requester: "alice",
        id: "s1",
      })) as IncomingTask["credentials"],
  }) satisfies Pick<IncomingTask, "event" | "credentials">;

let github: ReturnType<typeof fakeGitHub>;

beforeEach(() => {
  github = fakeGitHub();
  vi.stubGlobal("fetch", github.fetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("githubTriggers", () => {
  it("offers a trigger for each of GitHub's webhook events, named after it", () => {
    const names = Object.keys(githubTriggers(githubAccount)).filter(
      (name) => !polledTriggers.includes(name),
    );

    expect(names.toSorted()).toEqual(
      [
        ...repositoryEvents,
        "installation_target",
        "meta",
        "security_advisory",
      ].toSorted(),
    );
  });

  it("describes each event's actions in its config", () => {
    const triggers = githubTriggers(githubAccount);

    expect(triggers.issue_comment.config).toMatchObject({
      type: "object",
      properties: {
        repository: { type: "string" },
        actions: {
          type: "array",
          items: {
            type: "string",
            enum: ["created", "deleted", "edited", "pinned", "unpinned"],
          },
          minItems: 1,
          maxItems: 20,
          uniqueItems: true,
        },
      },
      required: ["repository"],
    });
    expect(triggers.push.config.properties).not.toHaveProperty("actions");
    expect(triggers.repository_dispatch.config).toMatchObject({
      properties: {
        actions: { items: { type: "string", minLength: 1, maxLength: 100 } },
      },
    });
    expect(triggers.installation_target.config).toMatchObject({
      properties: { account: { type: "string" } },
      required: ["account"],
    });
    expect(triggers.security_advisory.config).not.toHaveProperty("required");
  });

  it.each([
    [{}, ["github:42:issue_comment"]],
    [
      { actions: ["created", "edited"] },
      ["github:42:issue_comment.created", "github:42:issue_comment.edited"],
    ],
  ])(
    "subscribes an issue_comment schedule configured %o to %o",
    async (config, eventKeys) => {
      const activation = await activate("issue_comment", {
        repository: "acme/shop",
        ...config,
      });

      expect(activation).toEqual({ eventKeys });
      expect(
        github.requests.map(({ headers }) => headers.get("authorization")),
      ).toEqual(["Bearer gho_token"]);
    },
  );

  it("refuses a repository the schedule's account can't read", async () => {
    await expect(
      activate("push", { repository: "acme/secret" }),
    ).rejects.toThrow(
      new AgentJamError(
        "The schedule's GitHub account can't read acme/secret, so it can't be watched",
      ),
    );
  });

  it("subscribes an account event to the account its config names", async () => {
    await expect(
      activate("installation_target", { account: "acme" }),
    ).resolves.toEqual({
      eventKeys: ["github:account:7:installation_target"],
    });
  });

  it("refuses an account GitHub doesn't have", async () => {
    await expect(
      activate("installation_target", { account: "ghost" }),
    ).rejects.toThrow(
      new AgentJamError(
        "GitHub has no account named ghost, so it can't be watched",
      ),
    );
  });

  it("subscribes a global event without asking GitHub", async () => {
    const activation = await activate("security_advisory", {
      actions: ["published"],
    });

    expect(activation).toEqual({
      eventKeys: ["github:security_advisory.published"],
    });
    expect(github.requests).toEqual([]);
  });
});

describe("githubWebhooks", () => {
  it("reads an issue comment under its repository's event and action keys, with the delivery's id", async () => {
    const payload = commentPayload();

    const events = await readEvents("issue_comment", payload);

    expect(events).toEqual([
      {
        type: "event",
        eventKeys: [
          "github:42:issue_comment",
          "github:42:issue_comment.created",
        ],
        event: {
          id: "github:delivery:d1",
          summary:
            "issue_comment created in acme/shop by carol: #12 Checkout fails",
          data: {
            event: "issue_comment",
            action: "created",
            deliveryId: "d1",
            repository: "acme/shop",
            repositoryId: 42,
            sender: "carol",
            payload,
          },
        },
      },
    ]);
    await expectEventsParsed(
      githubTriggers(githubAccount).issue_comment,
      events,
    );
  });

  it.each(repositoryEvents)(
    "reads a %s delivery under its repository's keys",
    async (event) => {
      const events = await readEvents(event, {
        action: "created",
        repository,
        sender,
      });

      expect(events).toMatchObject([
        {
          eventKeys: [`github:42:${event}`, `github:42:${event}.created`],
          event: { id: "github:delivery:d1", data: { event } },
        },
      ]);
    },
  );

  it("reads an event without an action under only its base key", async () => {
    const payload = { ref: "refs/heads/main", repository, sender };

    const events = await readEvents("push", payload);

    expect(events).toMatchObject([
      {
        eventKeys: ["github:42:push"],
        event: {
          summary: "push in acme/shop by carol: refs/heads/main",
          data: { action: null },
        },
      },
    ]);
  });

  it.each([
    [
      "installation_target",
      { action: "renamed", account: { id: 7, login: "acme" } },
      [
        "github:account:7:installation_target",
        "github:account:7:installation_target.renamed",
      ],
    ],
    [
      "security_advisory",
      {
        action: "published",
        security_advisory: { summary: "RCE in left-pad" },
      },
      ["github:security_advisory", "github:security_advisory.published"],
    ],
    [
      "meta",
      { action: "deleted", hook_id: 3, hook: { type: "App" } },
      ["github:meta", "github:meta.deleted"],
    ],
  ])(
    "reads a %s delivery under its own scope's keys",
    async (event, payload, eventKeys) => {
      const triggers: Record<string, Trigger> = githubTriggers(githubAccount);

      const events = await readEvents(event, payload);

      expect(events).toMatchObject([
        {
          eventKeys,
          event: {
            data: { repository: null, repositoryId: null, sender: null },
          },
        },
      ]);
      await expectEventsParsed(triggers[event]!, events);
    },
  );

  it.each([
    ["a ping", "ping", { zen: "Keep it logically awesome.", hook_id: 3 }, "d1"],
    ["an event no trigger watches", "check_run", commentPayload(), "d1"],
    [
      "a repository event without a repository",
      "issue_comment",
      { action: "created" },
      "d1",
    ],
    ["a delivery without an id", "issue_comment", commentPayload(), null],
  ])("reads no events from %s", async (_case, event, payload, delivery) => {
    await expect(readEvents(event, payload, delivery)).resolves.toEqual([]);
  });

  it("leaves out an action key too long for an event key", async () => {
    const events = await readEvents("repository_dispatch", {
      action: "x".repeat(300),
      repository,
    });

    expect(events).toMatchObject([
      { eventKeys: ["github:42:repository_dispatch"] },
    ]);
  });
});

describe("oversized payloads", () => {
  it("leave out their largest fields, recording the API URL each comes back from", async () => {
    const event = await readEvent("issue_comment", oversizedEdit());
    const { data } = event;

    expect(data).toMatchObject({
      payload: { action: "edited", issue: issueOf(), repository, sender },
      omitted: { comment: commentUrl, changes: null },
    });
    expect(data?.payload).not.toHaveProperty("comment");
    expect(data?.payload).not.toHaveProperty("changes");
    expect(computeBytes(data)).toBeLessThanOrEqual(maxDataBytes);
    await expectEventsParsed(githubTriggers(githubAccount).issue_comment, [
      event,
    ]);
  });

  it("record a push's commits from the compare API, and no web URL", async () => {
    const { data } = await readEvent("push", oversizedPush());

    expect(data?.omitted).toEqual({ commits: compareUrl });
    expect(data?.payload).toHaveProperty("head_commit");
    expect(computeBytes(data)).toBeLessThanOrEqual(maxDataBytes);
  });

  it("always fit, however many large fields they have", async () => {
    const fields = Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [
        `field_${index}`,
        { url: `https://github.com/${index}`, text: "y".repeat(20_000) },
      ]),
    );

    const { data } = await readEvent("gollum", { ...fields, repository });

    expect(computeBytes(data)).toBeLessThanOrEqual(maxDataBytes);
    expect(new Set(Object.values(data?.omitted ?? {}))).toEqual(
      new Set([null]),
    );
  });
});

describe("readGitHubEvent", () => {
  it("returns an event that fit as is, without asking GitHub", async () => {
    const event = await readEvent("issue_comment", commentPayload());

    await expect(
      readGitHubEvent(taskOf(event), githubAccount),
    ).resolves.toEqual(event.data);
    expect(github.requests).toEqual([]);
  });

  it("fetches the omitted fields with the schedule's token", async () => {
    const event = await readEvent("issue_comment", oversizedEdit());

    const read = await readGitHubEvent(taskOf(event), githubAccount);

    expect(read.payload).toEqual({
      ...(event.data?.payload as JsonObject),
      comment: github.restComment,
    });
    expect(read.omitted).toEqual({ changes: null });
    expect(
      github.requests.map(({ url, headers }) => [
        url.href,
        headers.get("authorization"),
      ]),
    ).toEqual([[commentUrl, "Bearer gho_token"]]);
  });

  it("picks a push's commits out of the compare API's answer", async () => {
    const event = await readEvent("push", oversizedPush());

    const read = await readGitHubEvent(taskOf(event), githubAccount);

    expect(read.payload).toHaveProperty("commits", github.compared.commits);
    expect(read).not.toHaveProperty("omitted");
  });

  it("keeps a field GitHub no longer has in omitted", async () => {
    const event = await readEvent(
      "issue_comment",
      commentPayload({
        comment: commentOf({
          url: "https://api.github.com/repos/acme/shop/issues/comments/100",
          body: "x".repeat(90_000),
        }),
      }),
    );

    const read = await readGitHubEvent(taskOf(event), githubAccount);

    expect(read.payload).not.toHaveProperty("comment");
    expect(read.omitted).toEqual({
      comment: "https://api.github.com/repos/acme/shop/issues/comments/100",
    });
  });

  it("refuses to send the token anywhere but GitHub's API", async () => {
    const data: GitHubEventData = {
      event: "issues",
      action: "opened",
      deliveryId: "d1",
      repository: "acme/shop",
      repositoryId: 42,
      sender: "carol",
      payload: {},
      omitted: { issue: "https://evil.example/repos/acme/shop/issues/12" },
    };

    await expect(
      readGitHubEvent(
        taskOf({ id: "github:delivery:d1", summary: "Issue", data }),
        githubAccount,
      ),
    ).rejects.toThrow(
      new AgentJamError(
        "Refusing to send a GitHub token to https://evil.example/repos/acme/shop/issues/12",
      ),
    );
    expect(github.requests).toEqual([]);
  });

  it("reports GitHub's failure to answer", async () => {
    const event = await readEvent("issue_comment", oversizedEdit());
    github.fetch.mockResolvedValueOnce(
      new Response("Bad credentials", { status: 401 }),
    );

    await expect(readGitHubEvent(taskOf(event), githubAccount)).rejects.toThrow(
      new AgentJamError(
        `GitHub answered 401 for ${commentUrl}: Bad credentials`,
      ),
    );
  });

  it.each([
    ["no event", undefined],
    [
      "another trigger's event",
      { id: "github:42#7", summary: "PR", data: { number: 7 } },
    ],
  ])("throws for a task with %s", async (_case, event) => {
    await expect(readGitHubEvent(taskOf(event), githubAccount)).rejects.toThrow(
      new AgentJamError("The task's event isn't a GitHub webhook event"),
    );
  });
});

describe("a GitHub agent", () => {
  it("runs an issue_comment schedule once per delivery, even when GitHub redelivers it", async () => {
    const relay = new MemoryRelay();
    const payloads: JsonObject[] = [];
    const triggers = githubTriggers(githubAccount);
    const triager = await launch({
      name: "triager",
      network: relay,
      skills: [
        {
          name: "triage",
          description: "Answers issue comments",
          triggers: { issue_comment: triggers.issue_comment },
          connections: [githubAccount],
        },
      ],
      onTask: async (task: IncomingTask) => {
        const { payload } = await readGitHubEvent(task, githubAccount);
        payloads.push(payload);

        return "Answered";
      },
    });

    const alice = await launch({ name: "alice", network: relay });
    const schedule = await alice.schedule("triager", "Answer each comment", {
      skill: "triage",
      trigger: {
        name: "issue_comment",
        config: { repository: "acme/shop", actions: ["created"] },
      },
    });

    const runs: OutgoingTask[] = [];
    void drain(schedule.runs(), runs);
    const webhooks = githubWebhooks({ secret });
    const created = delivered("issue_comment", commentPayload());
    const edited = delivered(
      "issue_comment",
      commentPayload({ action: "edited" }),
      "d2",
    );

    await vi.waitFor(async () => {
      await triager.receiveEvents(webhooks, created);
      expect(runs).toHaveLength(1);
    });
    await triager.receiveEvents(webhooks, created);
    await triager.receiveEvents(webhooks, edited);
    await sleep(20);

    expect(runs.map(({ event }) => event?.id)).toEqual(["github:delivery:d1"]);
    expect(payloads).toEqual([commentPayload()]);

    await triager.close();
    await alice.close();
  });
});
