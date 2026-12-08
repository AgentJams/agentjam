import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type {
  ActionRequest,
  Agent,
  ConnectionCard,
  ConnectOptions,
  IncomingTask,
  OutgoingTask,
  Proposal,
  Skill,
  SkillCard,
  StopReason,
  Trigger,
  TriggerContext,
  TriggerSchedule,
} from "../src/index.js";
import {
  accept,
  AgentJamError,
  create,
  MemoryRelay,
  TaskFailedError,
} from "../src/index.js";
import { googleConnection } from "../src/platforms/google.js";
import { computeExpiry } from "../src/relay/subscriptions.js";
import { assertSubscriptions } from "../src/subscriptions.js";
import {
  card,
  idTokenOf,
  join,
  launch,
  type LaunchOptions,
} from "./helpers.js";
import { ScriptedRelay } from "./scriptedRelay.js";

const hour = 60 * 60 * 1000;
const day = 24 * hour;

const start = new Date("2026-01-05T08:00:00Z");

const expiry = new Date(start.getTime() + 30 * day);

const settle = () => vi.advanceTimersByTimeAsync(0);

const parse = (output: string) => JSON.parse(output) as Record<string, unknown>;

const postConfig = {
  type: "object",
  properties: { postId: { type: "string" } },
  required: ["postId"],
};

const subscribes = {
  skill: "watch-post",
  trigger: "reply",
  expiresAfter: { count: 30, unit: "day" },
} as const;

const createPost = {
  name: "create-post",
  description: "Publish a post other agents can reply to",
  input: z.object({ title: z.string() }),
  subscribes,
} satisfies Skill;

const createPostCard: SkillCard = {
  name: "create-post",
  description: "Publish a post other agents can reply to",
  subscribes,
};

const watchPostCard: SkillCard = {
  name: "watch-post",
  description: "Report each new reply to a post",
  triggers: [
    {
      name: "reply",
      description: "A new reply on the post",
      config: postConfig,
    },
  ],
};

const input = { title: "Rate limits" };

const reply = (id: string) => ({
  eventKeys: ["post:p1:reply"],
  id,
  summary: `Reply ${id}`,
});

/** A "reply" trigger that records the subscriptions it watches and why each stopped. */
const constructWatcher = () => {
  const started: TriggerSchedule[] = [];
  const stopped: StopReason[] = [];
  const trigger: Trigger = {
    description: "A new reply on the post",
    config: postConfig,
    onScheduleActive: (schedule) => {
      started.push(schedule);

      return {
        eventKeys: [`post:${String(schedule.config.postId)}:reply`],
        stop: ({ reason }) => {
          stopped.push(reason);
        },
      };
    },
  };

  return { started, stopped, trigger };
};

const constructWatchPost = (): Skill => ({
  name: "watch-post",
  description: "Report each new reply to a post",
  triggers: { reply: constructWatcher().trigger },
});

/** Publishes post p1 and subscribes its requester to its replies, or reports a run's reply. */
const post = (task: IncomingTask) => {
  if (task.skill === "watch-post") return `Saw ${task.event?.id}`;

  task.subscribe({ postId: "p1" });
  return "Posted p1";
};

const gmailScope = "https://www.googleapis.com/auth/gmail.readonly";

const revokeUrl = "https://oauth2.googleapis.com/revoke";

/** The callback URL Google redirects the human to after they open the request's link. */
const approve = ({ actions: [action] }: ActionRequest) => {
  const state = new URL(action!.url).searchParams.get("state");

  return `/oauth/callback?code=code-1&state=${state}`;
};

const textOf = async (task: OutgoingTask) => {
  const [artifact] = await task.result();
  return artifact?.type === "text" ? artifact.text : undefined;
};

/** Connects a "forum" whose create-post skill subscribes requesters to watch-post's replies, and an "alice" to post. */
const setup = async (
  forum: Partial<LaunchOptions> = {},
  alice: Partial<LaunchOptions> = {},
) => {
  const relay = new MemoryRelay();
  const watcher = constructWatcher();
  const executor = await launch({
    name: "forum",
    network: relay,
    skills: [
      createPost,
      {
        name: "watch-post",
        description: "Report each new reply to a post",
        triggers: { reply: watcher.trigger },
      },
    ],
    onTask: post,
    ...forum,
  });

  const requester = await launch({ name: "alice", network: relay, ...alice });
  return { relay, watcher, executor, requester };
};

const proposePost = (requester: Agent, options: { subscribe?: boolean } = {}) =>
  requester.propose("forum", "Ask about rate limits", {
    skill: "create-post",
    input,
    ...options,
  });

beforeEach(() => {
  vi.useFakeTimers({ now: start });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("subscriptions", () => {
  it("start once the task completes, as a trigger schedule the executor watches", async () => {
    const { watcher, requester } = await setup();

    const task = await proposePost(requester);
    const subscription = await task.getSubscription();
    await settle();

    expect(subscription).toMatchObject({
      id: `${task.id}:subscription`,
      to: "forum",
      skill: "watch-post",
      trigger: "reply",
      expiresAt: expiry,
    });
    expect(watcher.started).toEqual([
      expect.objectContaining({
        id: `${task.id}:subscription`,
        from: "alice",
        text: `Report each "reply" event of the subscription task "${task.id}" started: A new reply on the post`,
        skill: "watch-post",
        trigger: "reply",
        config: { postId: "p1" },
        expiresAt: expiry,
      }),
    ]);
  });

  it("stream a run for each event the executor dispatches", async () => {
    const { executor, requester } = await setup();
    const task = await proposePost(requester);
    const subscription = await task.getSubscription();
    const runs = subscription!.runs()[Symbol.asyncIterator]();
    await settle();

    await executor.dispatch(reply("r1"));
    const run = await runs.next();

    expect(run.value).toMatchObject({
      to: "forum",
      scheduleId: subscription!.id,
      event: { id: "r1", summary: "Reply r1" },
    });
    expect(await textOf(run.value as OutgoingTask)).toBe("Saw r1");
  });

  it("describe each run by the trigger event it reports", async () => {
    const texts: string[] = [];
    const { executor, requester } = await setup({
      onTask: (task) => {
        if (task.scheduleId) texts.push(task.text);
        return post(task);
      },
    });
    const task = await proposePost(requester);
    const subscription = await task.getSubscription();
    const runs = subscription!.runs()[Symbol.asyncIterator]();
    await settle();

    await executor.dispatch(reply("r1"));
    const run = await runs.next();
    await (run.value as OutgoingTask).result();

    expect(texts).toEqual([
      `Report each "reply" event of the subscription task "${task.id}" started: A new reply on the post`,
    ]);
  });

  it("hand their runs to onRun while nothing reads them", async () => {
    const onRun = vi.fn<NonNullable<ConnectOptions["onRun"]>>();
    const { executor, requester } = await setup({}, { onRun });
    const task = await proposePost(requester);
    await task.result();
    await settle();

    await executor.dispatch(reply("r1"));
    await settle();

    expect(onRun).toHaveBeenCalledWith(
      expect.objectContaining({ scheduleId: `${task.id}:subscription` }),
      requester,
    );
  });

  it("end once the requester ends them, stopping the executor's trigger", async () => {
    const { watcher, requester } = await setup();
    const task = await proposePost(requester);
    const subscription = await task.getSubscription();
    await settle();

    await subscription!.end("Done watching");
    await settle();

    await expect(subscription!.ended()).resolves.toBe("Done watching");
    expect(watcher.stopped).toEqual(["ended"]);
  });

  it("end once the executor ends them", async () => {
    const { executor, requester } = await setup();
    const task = await proposePost(requester);
    const subscription = await task.getSubscription();
    await settle();

    await executor.endSchedule("alice", subscription!.id, "Post deleted");

    await expect(subscription!.ended()).resolves.toBe("Post deleted");
  });

  it("end at their expiry", async () => {
    const { requester } = await setup();
    const task = await proposePost(requester);
    const subscription = await task.getSubscription();

    await vi.advanceTimersByTimeAsync(31 * day);

    await expect(subscription!.ended()).resolves.toBe(
      "The schedule reached its expiry",
    );
  });

  it("don't start once the requester opts out, which onProposal sees", async () => {
    const proposals: Proposal[] = [];
    const { watcher, requester } = await setup({
      onProposal: (proposal) => {
        proposals.push(proposal);
        return accept();
      },
    });

    const task = await proposePost(requester, { subscribe: false });
    const subscription = await task.getSubscription();
    await settle();

    expect(subscription).toBeUndefined();
    expect(await textOf(task)).toBe("Posted p1");
    expect(proposals).toMatchObject([
      { skill: "create-post", subscribe: false },
    ]);
    expect(watcher.started).toEqual([]);
  });

  it("let an opted-out task complete without subscribe()", async () => {
    const { requester } = await setup({ onTask: () => "Posted p1" });

    const task = await proposePost(requester, { subscribe: false });

    expect(await textOf(task)).toBe("Posted p1");
  });

  it("fail a task of a subscribing skill that completes without subscribe()", async () => {
    const { requester } = await setup({ onTask: () => "Posted p1" });

    const task = await proposePost(requester);

    await expect(task.result()).rejects.toThrow(
      new TaskFailedError(
        'The "create-post" skill subscribes its requester to the "reply" trigger of the "watch-post" skill, so its tasks must call subscribe() before they complete',
      ),
    );
  });

  it("let a task of a skill whose subscribes is optional complete without subscribe(), starting none", async () => {
    const { requester } = await setup({
      skills: [
        { ...createPost, subscribes: { ...subscribes, optional: true } },
        constructWatchPost(),
      ],
      onTask: () => "Merged already",
    });

    const task = await proposePost(requester);

    expect(await textOf(task)).toBe("Merged already");
    await expect(task.getSubscription()).resolves.toBeUndefined();
  });

  it("start for a priced skill, running it on each event", async () => {
    const price = { model: "flat", amountCents: 5, currency: "usd" } as const;
    const { executor, requester } = await setup({
      skills: [createPost, { ...constructWatchPost(), price }],
    });
    const task = await proposePost(requester);
    const subscription = await task.getSubscription();
    const runs = subscription!.runs()[Symbol.asyncIterator]();
    await settle();

    await executor.dispatch(reply("r1"));
    const run = await runs.next();

    expect(await textOf(run.value as OutgoingTask)).toBe("Saw r1");
  });

  it("refuse subscribe() for a skill that declares no subscribes", async () => {
    const { requester } = await setup({
      onTask: (task) => {
        task.subscribe({ postId: "p1" });
        return "Watching";
      },
    });

    const task = await requester.propose("forum", "Watch a post", {
      skill: "watch-post",
    });

    await expect(task.result()).rejects.toThrow(
      new TaskFailedError(
        'The task calls for the "watch-post" skill, which declares no subscribes, so it can\'t subscribe its requester',
      ),
    );
  });

  it("refuse subscribe() on a run of a schedule, which completes without it", async () => {
    const { requester } = await setup({
      onTask: (task) => {
        if (task.run === 2) return "Posted";

        task.subscribe({ postId: "p1" });
        return "Posted";
      },
    });
    const schedule = await requester.schedule("forum", "Post daily", {
      cron: { expression: "0 9 * * *" },
      skill: "create-post",
      input,
    });
    const runs = schedule.runs()[Symbol.asyncIterator]();

    await vi.advanceTimersByTimeAsync(hour + day);
    const first = (await runs.next()).value as OutgoingTask;
    const second = (await runs.next()).value as OutgoingTask;

    await expect(first.result()).rejects.toThrow(
      new TaskFailedError(
        `Task "${first.id}" is a run of schedule ${schedule.id}, so it can't subscribe its requester`,
      ),
    );
    expect(await textOf(second)).toBe("Posted");
    await expect(second.getSubscription()).resolves.toBeUndefined();
  });

  it("refuse a config the trigger's schema doesn't match", async () => {
    const { requester } = await setup({
      onTask: (task) => {
        task.subscribe({ postId: 7 });
        return "Posted";
      },
    });

    const task = await proposePost(requester);

    await expect(task.result()).rejects.toThrow(
      new TaskFailedError(
        'Config for the "reply" trigger doesn\'t match its schema: config/postId must be string',
      ),
    );
  });

  it("reject getSubscription() once the task fails", async () => {
    const { requester } = await setup({
      onTask: () => {
        throw new AgentJamError("The forum is down");
      },
    });

    const task = await proposePost(requester);

    await expect(task.getSubscription()).rejects.toThrow(
      new TaskFailedError("The forum is down"),
    );
  });
});

describe("skill cards", () => {
  it("show whether a skill's subscribes is optional", async () => {
    const optional = { ...subscribes, optional: true } as const;
    const { requester } = await setup({
      skills: [{ ...createPost, subscribes: optional }, constructWatchPost()],
    });

    const [forum] = await requester.find({ skill: "create-post" });

    expect(forum?.skills).toContainEqual(
      expect.objectContaining({ name: "create-post", subscribes: optional }),
    );
  });

  it("show the trigger a skill subscribes requesters to", async () => {
    const { requester } = await setup();

    const [forum] = await requester.find({ skill: "create-post" });

    expect(forum?.skills).toContainEqual(
      expect.objectContaining({ name: "create-post", subscribes }),
    );
  });
});

describe("profiles", () => {
  const watchPost = {
    name: "watch-post",
    description: "Report each new reply to a post",
    triggers: { reply: constructWatcher().trigger },
  } satisfies Skill;

  const refusals: [string, Skill[], string][] = [
    [
      "its own trigger",
      [
        {
          ...watchPost,
          subscribes: { ...subscribes, skill: "watch-post" },
        },
      ],
      'The "watch-post" skill can\'t subscribe its requesters to a trigger of its own',
    ],
    [
      "a skill the agent doesn't have",
      [createPost],
      'The "create-post" skill subscribes to the "watch-post" skill, which the agent doesn\'t have',
    ],
    [
      "a trigger its skill doesn't declare",
      [createPost, { ...watchPost, triggers: {} }],
      'The "create-post" skill subscribes to the "reply" trigger, which the "watch-post" skill doesn\'t declare',
    ],
    [
      "a skill needing a connection it doesn't declare",
      [
        createPost,
        { ...watchPost, connections: [{ provider: "slack", scopes: [] }] },
      ],
      'The "create-post" skill subscribes to the "watch-post" skill, so it must declare every connection the "watch-post" skill needs',
    ],
    [
      "no expiry",
      [
        {
          ...createPost,
          subscribes: { skill: "watch-post", trigger: "reply" },
        } as unknown as Skill,
        watchPost,
      ],
      'The "create-post" skill\'s subscription must expire after a whole number from 1 to 365 days, weeks or months',
    ],
    [
      "an expiry past 365 units",
      [
        {
          ...createPost,
          subscribes: {
            ...subscribes,
            expiresAfter: { count: 366, unit: "day" },
          },
        },
        watchPost,
      ],
      'The "create-post" skill\'s subscription must expire after a whole number from 1 to 365 days, weeks or months',
    ],
    [
      "a fractional expiry",
      [
        {
          ...createPost,
          subscribes: {
            ...subscribes,
            expiresAfter: { count: 1.5, unit: "week" },
          },
        },
        watchPost,
      ],
      'The "create-post" skill\'s subscription must expire after a whole number from 1 to 365 days, weeks or months',
    ],
  ];

  it.each(refusals)(
    "refuse a skill subscribing to %s",
    async (_case, skills, message) => {
      const network = new MemoryRelay();

      await expect(create({ name: "forum", network, skills })).rejects.toThrow(
        new AgentJamError(message),
      );
    },
  );

  it.each([
    { model: "flat", amountCents: 5, currency: "usd" },
    { model: "cost_plus", markupBps: 1000, currency: "usd" },
  ] as const)(
    "accept a skill subscribing to a skill priced %o",
    async (price) => {
      const network = new MemoryRelay();

      await expect(
        create({
          name: "forum",
          network,
          skills: [createPost, { ...watchPost, price }],
        }),
      ).resolves.toBeDefined();
    },
  );

  it("accept a skill subscribing to a skill whose connections it declares", async () => {
    const network = new MemoryRelay();
    const connections = [{ provider: "github", scopes: ["repo"] }];

    await expect(
      create({
        name: "forum",
        network,
        skills: [
          { ...createPost, connections },
          { ...watchPost, connections },
        ],
      }),
    ).resolves.toBeDefined();
  });

  it("are refused by the memory relay when they subscribe to a skill's own trigger", async () => {
    const relay = new MemoryRelay();
    const looping = { ...watchPostCard, subscribes: { ...subscribes } };

    await expect(relay.create("forum", { skills: [looping] })).rejects.toThrow(
      'The "watch-post" skill can\'t subscribe its requesters to a trigger of its own',
    );
  });
});

/** Connects a "forum" whose skills both need Google, revoking its grants on end, and an "alice" whose human connects it. */
const setupConnected = async () => {
  const relay = new ScriptedRelay();
  const google = googleConnection({
    scopes: [gmailScope],
    clientId: "client-id",
    clientSecret: "client-secret",
    redirectUri: "https://forum.example/oauth/callback",
    revokeOnEnd: true,
  });
  const contexts: TriggerContext[] = [];
  const watchReplies: Trigger = {
    description: "A new reply on the post",
    config: postConfig,
    onScheduleActive: (_schedule, context) => {
      contexts.push(context);
    },
  };

  const forum = await launch({
    name: "forum",
    network: relay,
    skills: [
      { ...createPost, connections: [google] },
      {
        ...constructWatchPost(),
        triggers: { reply: watchReplies },
        connections: [google],
      },
    ],
    onTask: post,
  });

  const requester = await launch({
    name: "alice",
    network: relay,
    onActionRequired: async (request) => {
      await google.callback(approve(request));
    },
  });

  const holders = () => forum.grants(google);

  return { relay, google, contexts, requester, holders };
};

describe("subscriptions to a skill with connections", () => {
  const fetch = vi.fn<typeof globalThis.fetch>();

  beforeEach(() => {
    fetch.mockImplementation(async (url) =>
      url === revokeUrl
        ? new Response(null, { status: 200 })
        : Response.json({
            access_token: "access-1",
            refresh_token: "refresh-1",
            expires_in: 3600,
            id_token: idTokenOf({ sub: "1234" }),
          }),
    );
    vi.stubGlobal("fetch", fetch);
  });

  afterEach(() => {
    fetch.mockReset();
    vi.unstubAllGlobals();
  });

  const revocations = () =>
    fetch.mock.calls.filter(([url]) => url === revokeUrl).length;

  it("let the subscription's trigger use the accounts its task was granted once the task releases them", async () => {
    const { google, contexts, requester } = await setupConnected();

    const task = await proposePost(requester);
    await task.getSubscription();
    await settle();

    expect(contexts).toHaveLength(1);
    await expect(contexts[0]!.credentials(google)).resolves.toBe("access-1");
    expect(revocations()).toBe(0);
  });

  it("revoke the task's grant only once the subscription ends, with revokeOnEnd", async () => {
    const { requester, holders } = await setupConnected();
    const task = await proposePost(requester);
    const subscription = await task.getSubscription();
    await settle();
    const revokedBeforeEnd = revocations();

    await subscription!.end("Done watching");
    await settle();

    expect(revokedBeforeEnd).toBe(0);
    expect(revocations()).toBe(1);
    await expect(holders()).resolves.toEqual([]);
  });

  it("release the subscription's accounts once the network refuses it, though the executor never saw it start", async () => {
    const { relay, contexts, requester, holders } = await setupConnected();
    relay.withholdNextStart();
    const task = await proposePost(requester);
    await task.result();
    await settle();
    const heldBeforeRefusal = await holders();

    relay.refuseSubscription({
      requester: "alice",
      taskId: task.id,
      executor: "forum",
    });
    await settle();

    expect(contexts).toEqual([]);
    expect(heldBeforeRefusal).toEqual([
      expect.objectContaining({
        requester: "alice",
        id: `${task.id}:subscription`,
      }),
    ]);
    expect(revocations()).toBe(1);
    await expect(holders()).resolves.toEqual([]);
  });

  it("hand nothing over once the requester opts out", async () => {
    const { requester, holders } = await setupConnected();

    const task = await proposePost(requester, { subscribe: false });
    await task.result();
    await settle();

    expect(revocations()).toBe(1);
    await expect(holders()).resolves.toEqual([]);
  });

  it("release the subscription's accounts once the completion is refused", async () => {
    const { relay, requester, holders } = await setupConnected();
    relay.refuseNext("task.complete", new AgentJamError("Refused"));

    await proposePost(requester);
    await settle();

    expect(revocations()).toBe(1);
    await expect(holders()).resolves.toEqual([]);
  });
});

const github = { provider: "github", scopes: { default: ["repo"] } };

const datadog = { provider: "datadog", kind: "secret", scopes: {} } as const;

const gmail = { provider: "gmail", scopes: { default: ["gmail.modify"] } };

const outlook = { provider: "outlook", scopes: { default: ["Mail.Read"] } };

const imap = { provider: "imap", scopes: { default: [] } };

const email = (
  options: NonNullable<ConnectionCard["options"]>,
): ConnectionCard => ({ provider: "email", scopes: {}, options });

const subscribing = (offered: ConnectionCard[], needed: ConnectionCard[]) => [
  { ...createPostCard, connections: offered },
  { ...watchPostCard, connections: needed },
];

describe("subscription connections", () => {
  it.each<[string, ConnectionCard[], ConnectionCard[]]>([
    ["the same scopes", [github], [github]],
    [
      "fewer scopes",
      [{ provider: "github", scopes: { default: ["repo", "read:org"] } }],
      [github],
    ],
    ["the same secret connection", [datadog], [datadog]],
    [
      "an any-of connection with an option for each of the subscriber's",
      [email([gmail, outlook])],
      [email([gmail, outlook, imap])],
    ],
    [
      "an any-of connection under the provider of the subscriber's plain one",
      [{ provider: "email", scopes: {} }],
      [email([gmail, outlook])],
    ],
  ])("allow a target needing %s", (_case, offered, needed) => {
    expect(() =>
      assertSubscriptions(subscribing(offered, needed)),
    ).not.toThrow();
  });

  it.each<[string, ConnectionCard[], ConnectionCard[]]>([
    ["a provider the subscriber lacks", [], [github]],
    [
      "more scopes",
      [{ provider: "github", scopes: { default: ["read:org"] } }],
      [github],
    ],
    [
      "a token the subscriber lacks",
      [{ provider: "slack", scopes: { bot: ["chat:write"] } }],
      [
        {
          provider: "slack",
          scopes: { bot: ["chat:write"], user: ["search:read"] },
        },
      ],
    ],
    [
      "an OAuth connection where the subscriber declares a secret one",
      [datadog],
      [{ provider: "datadog", scopes: {} }],
    ],
    [
      "an any-of connection lacking one of the subscriber's options",
      [email([gmail, outlook])],
      [email([gmail])],
    ],
    [
      "a plain connection under the provider of the subscriber's any-of one",
      [email([gmail])],
      [{ provider: "email", scopes: {} }],
    ],
  ])("refuse a target needing %s", (_case, offered, needed) => {
    expect(() => assertSubscriptions(subscribing(offered, needed))).toThrow(
      new AgentJamError(
        'The "create-post" skill subscribes to the "watch-post" skill, so it must declare every connection the "watch-post" skill needs',
      ),
    );
  });
});

describe("subscription expiry", () => {
  it.each([
    [
      { count: 2, unit: "week" },
      "2026-01-05T08:00:00Z",
      "2026-01-19T08:00:00.000Z",
    ],
    [
      { count: 13, unit: "month" },
      "2026-01-05T08:00:00Z",
      "2027-02-05T08:00:00.000Z",
    ],
    [
      { count: 1, unit: "month" },
      "2026-01-31T08:00:00Z",
      "2026-03-03T08:00:00.000Z",
    ],
  ] as const)("adds %o to %s", (period, from, expected) => {
    expect(computeExpiry(period, new Date(from)).toISOString()).toBe(expected);
  });
});

/** Joins a "forum" and an "alice", proposing alice's task "post" to the forum, which accepts it. */
const acceptPost = async (
  proposal: Record<string, unknown> = {},
  cards: SkillCard[] = [createPostCard, watchPostCard],
) => {
  const relay = new MemoryRelay();
  const forum = await join(relay, card("forum", cards));
  const alice = await join(relay, card("alice"));
  await alice.connection.send({
    type: "task.propose",
    id: "post",
    to: "forum",
    text: "Post",
    skill: "create-post",
    ...proposal,
  });
  await settle();
  await forum.connection.send({
    type: "task.accept",
    id: "accept",
    to: "alice",
    replyTo: "post",
  });

  return { forum, alice };
};

const completion = {
  type: "task.complete",
  id: "done",
  to: "alice",
  taskId: "post",
} as const;

describe("the memory relay", () => {
  it("tells the requester the subscription it started, without the executor's config", async () => {
    const { forum, alice } = await acceptPost();

    await forum.connection.send({
      ...completion,
      subscription: { config: { postId: "p1" } },
    });
    await settle();

    expect(alice.inbox.at(-1)).toEqual({
      ...completion,
      from: "forum",
      subscription: {
        scheduleId: "post:subscription",
        skill: "watch-post",
        trigger: "reply",
        expiresAt: expiry.toISOString(),
      },
    });
    expect(forum.inbox.at(-1)).toMatchObject({
      type: "schedule.start",
      from: "alice",
      scheduleId: "post:subscription",
      skill: "watch-post",
      trigger: "reply",
      config: { postId: "p1" },
      expiresAt: expiry.toISOString(),
    });
  });

  it.each([
    [
      "A new reply on the post",
      'Report each "reply" event of the subscription task "post" started: A new reply on the post',
    ],
    ["", 'Report each "reply" event of the subscription task "post" started'],
  ])(
    "names the subscription's runs after its trigger described as %j",
    async (description, text) => {
      const [trigger] = watchPostCard.triggers!;
      const { forum } = await acceptPost({}, [
        createPostCard,
        { ...watchPostCard, triggers: [{ ...trigger!, description }] },
      ]);

      await forum.connection.send({
        ...completion,
        subscription: { config: { postId: "p1" } },
      });
      await settle();

      expect(forum.inbox.at(-1)).toMatchObject({
        type: "schedule.start",
        text,
      });
    },
  );

  it("refuses a completion that leaves out the subscription", async () => {
    const { forum } = await acceptPost();

    await expect(forum.connection.send(completion)).rejects.toThrow(
      'The "create-post" skill subscribes its requester, so task "post" must complete with a subscription',
    );
  });

  it("starts none for a completion that leaves out an optional subscription", async () => {
    const optional = { ...subscribes, optional: true } as const;
    const { forum, alice } = await acceptPost({}, [
      { ...createPostCard, subscribes: optional },
      watchPostCard,
    ]);

    await forum.connection.send(completion);
    await settle();

    expect(alice.inbox.at(-1)).toEqual({ ...completion, from: "forum" });
    expect(forum.inbox.map(({ type }) => type)).not.toContain("schedule.start");
  });

  it("refuses a config the trigger's schema doesn't match", async () => {
    const { forum } = await acceptPost();

    await expect(
      forum.connection.send({ ...completion, subscription: { config: {} } }),
    ).rejects.toThrow(
      "Config for the \"reply\" trigger doesn't match its schema: config must have required property 'postId'",
    );
  });

  it("ignores the subscription of a requester that opted out", async () => {
    const { forum, alice } = await acceptPost({ subscribe: false });

    await forum.connection.send({
      ...completion,
      subscription: { config: { postId: "p1" } },
    });
    await settle();

    expect(alice.inbox.at(-1)).toEqual({ ...completion, from: "forum" });
    expect(forum.inbox.map(({ type }) => type)).toEqual(["task.propose"]);
  });

  it("refuses a subscription from a skill that declares no subscribes", async () => {
    const { forum } = await acceptPost({ skill: "watch-post" });

    await expect(
      forum.connection.send({
        ...completion,
        subscription: { config: { postId: "p1" } },
      }),
    ).rejects.toThrow(
      'Task "post" can\'t start a subscription, since only a one-off task of a skill with subscribes can',
    );
  });

  it("refuses a subscription from a preparation, which completes without one", async () => {
    const { forum } = await acceptPost({
      prepare: true,
      parent: { kind: "task", requester: "carol", id: "launch" },
    });

    await expect(
      forum.connection.send({
        ...completion,
        subscription: { config: { postId: "p1" } },
      }),
    ).rejects.toThrow(
      'Task "post" can\'t start a subscription, since only a one-off task of a skill with subscribes can',
    );
    await expect(forum.connection.send(completion)).resolves.toBeUndefined();
  });
});

const callTool = async (agent: Agent, name: string, toolInput: unknown) => {
  const found = agent.tools.find((tool) => tool.name === name);
  if (!found) throw new Error(`${agent.name} has no tool named ${name}`);

  return parse((await found.execute(toolInput)).text);
};

const delegatePost = (agent: Agent, fields: Record<string, unknown> = {}) =>
  callTool(agent, "delegate_task", {
    agent: "forum",
    task: "Ask about rate limits",
    skill: "create-post",
    input: JSON.stringify(input),
    ...fields,
  });

describe("network tools", () => {
  it("delegate_task reports the subscription a task started", async () => {
    const { requester } = await setup();

    const delegated = await delegatePost(requester);

    const scheduleId = `${String(delegated.taskId)}:subscription`;

    expect(delegated.subscription).toEqual({
      scheduleId,
      skill: "watch-post",
      trigger: "reply",
      expiresAt: "2026-02-04T08:00:00.000Z",
      note: `You're now subscribed to "reply" events of "watch-post" until 2026-02-04T08:00:00.000Z as schedule "${scheduleId}".`,
    });
  });

  it("delegate_task opts out of the subscription", async () => {
    const proposals: Proposal[] = [];
    const { requester } = await setup({
      onProposal: (proposal) => {
        proposals.push(proposal);
        return accept();
      },
    });

    const delegated = await delegatePost(requester, { subscribe: false });

    expect(delegated.subscription).toBeUndefined();
    expect(proposals).toMatchObject([{ subscribe: false }]);
  });

  it("wait_for_tasks reports the subscription a task started", async () => {
    const { requester } = await setup();
    const { taskId } = await delegatePost(requester, { wait: false });

    const waited = await callTool(requester, "wait_for_tasks", {
      taskIds: [taskId],
    });

    expect(waited).toMatchObject({
      tasks: [
        {
          taskId,
          status: "completed",
          subscription: {
            scheduleId: `${String(taskId)}:subscription`,
            skill: "watch-post",
            trigger: "reply",
            expiresAt: expiry.toISOString(),
            note: `You're now subscribed to "reply" events of "watch-post" until ${expiry.toISOString()} as schedule "${String(taskId)}:subscription".`,
          },
        },
      ],
    });
  });

  it("get_schedule and end_schedule act on a subscription", async () => {
    const { executor, requester, watcher } = await setup();
    const delegated = await delegatePost(requester);
    const { scheduleId } = delegated.subscription as { scheduleId: string };
    await settle();

    await executor.dispatch(reply("r1"));
    await settle();
    const checked = await callTool(requester, "get_schedule", { scheduleId });
    const found = requester.tools.find(({ name }) => name === "end_schedule");
    await found?.execute({ scheduleId });
    await settle();

    expect(checked).toMatchObject({
      scheduleId,
      agent: "forum",
      status: "active",
      expiresAt: expiry.toISOString(),
      runs: 1,
      finished: [{ taskId: `${scheduleId}:1`, status: "completed" }],
    });
    expect(watcher.stopped).toEqual(["ended"]);
  });
});
