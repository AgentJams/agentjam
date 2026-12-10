import {
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  vi,
} from "vitest";
import { z } from "zod";
import type {
  AccessOptions,
  ActionRequest,
  Agent,
  CredentialSource,
  Delegate,
  DelegatePicker,
  IncomingTask,
  OAuthConnection,
  Proposal,
  ProposalAction,
  Schedule,
  Skill,
  SkillCard,
  SkillHandler,
  TriggerSchedule,
} from "../src/index.js";
import {
  AgentJamError,
  MemoryRelay,
  oauthConnection,
  reject,
  TaskRejectedError,
} from "../src/index.js";
import { githubConnection } from "../src/platforms/github.js";
import { googleConnection } from "../src/platforms/google.js";
import { grafanaConnection } from "../src/platforms/grafana.js";
import {
  aborted,
  card,
  flush,
  idTokenOf,
  join,
  launch,
  type LaunchOptions,
  startFirstRunsRightAway,
} from "./helpers.js";
import { ScriptedRelay } from "./scriptedRelay.js";

const gmail = "https://www.googleapis.com/auth/gmail.readonly";

const calendar = "https://www.googleapis.com/auth/calendar.readonly";

const revokeUrl = "https://oauth2.googleapis.com/revoke";

const identity = idTokenOf({ sub: "1234" });

const daily = { expression: "0 9 * * *" };

type Joined = Awaited<ReturnType<typeof join>>;

const googleOf = (scopes = [gmail], revokeOnEnd = false) =>
  googleConnection({
    scopes,
    clientId: "client-id",
    clientSecret: "client-secret",
    redirectUri: "https://executor.example/oauth/callback",
    revokeOnEnd,
  });

const github = githubConnection({
  scopes: ["repo"],
  clientId: "client-id",
  clientSecret: "client-secret",
  redirectUri: "https://executor.example/oauth/callback",
});

const inboxSkill = (google: OAuthConnection): Skill => ({
  name: "inbox",
  description: "Summarizes your inbox",
  connections: [google],
});

const urlOf = ({ actions }: ActionRequest) => {
  const [action] = actions;
  if (!action) throw new Error("Expected an action");

  return new URL(action.url);
};

/** The callback URL Google redirects the human to after they open the request's link. */
const approve = (request: ActionRequest, query = "code=code-1") =>
  `/oauth/callback?${query}&state=${urlOf(request).searchParams.get("state")}`;

/** Connects an "inbox" executor whose skill needs Google, and an "alice" that hears what her human must do. */
const setup = async (
  executor: Partial<LaunchOptions> = {},
  google = googleOf(),
) => {
  const relay = new ScriptedRelay();
  const requests: ActionRequest[] = [];
  const heard: PromiseWithResolvers<ActionRequest>[] = [];
  const nth = (index: number) => (heard[index] ??= Promise.withResolvers());
  let taken = 0;

  await launch({
    name: "inbox",
    network: relay,
    skills: [inboxSkill(google)],
    onTask: async (task) => `Token ${await task.credentials(google)}`,
    ...executor,
  });

  const requester = await launch({
    name: "alice",
    network: relay,
    onActionRequired: (request) => {
      nth(requests.length).resolve(request);
      requests.push(request);
    },
  });

  const next = () => nth(taken++).promise;
  return { relay, google, requester, requests, next };
};

const digestOf = (agent = "inbox", skill = "inbox"): Skill & SkillHandler => ({
  name: "digest",
  description: "Digests your day",
  delegates: [{ agent, skill }],
});

/** A "digest" skill that hands off to whichever delegates `delegates` picks from the proposal's source. */
type Source = { source: "mail" | "notes" };

const pickingDigest = (delegates: DelegatePicker<Source>): Skill<Source> => ({
  ...digestOf(),
  input: z.object({ source: z.enum(["mail", "notes"]) }),
  delegates,
});

/** Picks "inbox" for proposals sourced from mail, and nothing for any other source. */
const pickBySource = () =>
  vi.fn<(proposal: Proposal<Source>) => Delegate[]>(({ input }) =>
    input.source === "mail" ? [{ agent: "inbox", skill: "inbox" }] : [],
  );

const scheduleFrom = (requester: Agent, source: string) =>
  requester.schedule("planner", "Daily digest", {
    skill: "digest",
    cron: daily,
    input: { source },
  });

const awaitFirstRun = async (schedule: Schedule) => {
  const first = await schedule.runs()[Symbol.asyncIterator]().next();
  if (first.done) throw new Error("Expected a run");

  return first.value;
};

const firstRun = async (schedule: Schedule) =>
  (await awaitFirstRun(schedule)).result();

const delegateReady = (delegate: Joined) =>
  delegate.connection.send({
    type: "connection.ready",
    id: "p:ready",
    to: "inbox",
    proposalId: "p",
    provider: "google",
  });

const describeAccess =
  (source: CredentialSource) => async (task: IncomingTask) => {
    const account = await task.account(source);
    const tokens = await Promise.all([
      task.credentials(source),
      task.credentials(source, "user"),
    ]);

    return `${tokens.join(" ")} for ${account?.id ?? "an unknown account"}`;
  };

/** Runs a task of an "inbox" skill whose only connection is `source`, reporting what it can reach. */
const runWith = async (source: CredentialSource) => {
  const { requester } = await setup({
    skills: [{ ...inboxSkill(googleOf()), connections: [source] }],
    onTask: describeAccess(source),
  });
  const task = await requester.propose("inbox", "Summarize", {
    skill: "inbox",
  });

  return task.result();
};

/** Adds a "planner" whose "digest" skill always hands each run off to `delegate`'s "inbox" skill. */
const delegating = async (
  google = googleOf(),
  planner: Partial<LaunchOptions> = {},
  delegate = "inbox",
) => {
  const started = vi.fn<() => void>();
  const { relay, requester, requests, next } = await setup({}, google);
  await launch({
    name: "planner",
    network: relay,
    skills: [digestOf(delegate)],
    onTask: async (task, agent) => {
      started();
      const delegated = await agent.propose("inbox", task.text, {
        skill: "inbox",
      });
      const [artifact] = await delegated.result();
      return artifact?.type === "text" ? artifact.text : undefined;
    },
    ...planner,
  });

  const schedule = (cron = daily) =>
    requester.schedule("planner", "Daily digest", {
      skill: "digest",
      cron,
    });

  return { requester, requests, next, started, schedule };
};

const relaying =
  (agent: string, skill: string) =>
  async (task: IncomingTask, launched: Agent) => {
    const delegated = await launched.propose(agent, task.text, { skill });
    const [artifact] = await delegated.result();
    return artifact?.type === "text" ? artifact.text : undefined;
  };

/** Adds a "planner" whose "digest" skill hands off to a "router", whose "route" skill hands off to "inbox". */
const chaining = async (
  google = googleOf(),
  route: Pick<SkillHandler, "delegates"> = {},
) => {
  const { relay, requester, requests, next } = await setup({}, google);
  await launch({
    name: "router",
    network: relay,
    skills: [
      {
        ...digestOf(),
        name: "route",
        description: "Routes your mail",
        ...route,
      },
    ],
    onTask: relaying("inbox", "inbox"),
  });

  await launch({
    name: "planner",
    network: relay,
    skills: [digestOf("router", "route")],
    onTask: relaying("router", "route"),
  });

  return { requester, requests, next };
};

const proposeInbox = (requester: Agent) =>
  requester.propose("inbox", "Summarize", { skill: "inbox" });

/** Runs `act` once `connection` next authorizes a grant, while its agent still judges the proposal. */
const actAfterNextAuthorization = (
  connection: OAuthConnection,
  act: () => Promise<unknown>,
) => {
  const authorize = connection.authorize.bind(connection);
  vi.spyOn(connection, "authorize").mockImplementationOnce(async (...args) => {
    const url = await authorize(...args);
    await act();

    return url;
  });
};

const scheduleInbox = (requester: Agent) =>
  requester.schedule("inbox", "Daily summary", {
    skill: "inbox",
    cron: daily,
  });

const copyOf = (requester: string) => ({
  kind: "oauth",
  provider: "google",
  url: expect.any(String),
  origin: { requester, taskId: expect.any(String), executor: "inbox" },
});

beforeEach(async () => {
  await startFirstRunsRightAway();
});

describe("connections", () => {
  const fetch = vi.fn<typeof globalThis.fetch>();

  beforeEach(() => {
    fetch.mockReset();
    fetch.mockImplementation(async (url) =>
      url === revokeUrl
        ? new Response(null, { status: 200 })
        : Response.json({
            access_token: "access-1",
            expires_in: 3600,
            id_token: identity,
          }),
    );
    vi.stubGlobal("fetch", fetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const revocations = () =>
    fetch.mock.calls.filter(([url]) => url === revokeUrl).length;

  const grantOnly = (scope: string) =>
    fetch.mockImplementation(async () =>
      Response.json({
        access_token: "access-1",
        expires_in: 3600,
        scope,
        id_token: identity,
      }),
    );

  it("advertises each connection's provider and scopes, but nothing else", async () => {
    const { requester } = await setup();

    const [found] = await requester.find({ skill: "inbox" });

    expect(found?.skills).toEqual([
      {
        name: "inbox",
        description: "Summarizes your inbox",
        connections: [{ provider: "google", scopes: { default: [gmail] } }],
      },
    ]);
  });

  it("holds a task until the human connects, then passes it a token and keeps the grant once done", async () => {
    const started = vi.fn<() => void>();
    const google = googleOf();
    const { requester, next } = await setup(
      {
        onTask: async (task) => {
          started();
          return `Token ${await task.credentials(google)}`;
        },
      },
      google,
    );

    const task = await requester.propose("inbox", "Summarize", {
      skill: "inbox",
    });
    const request = await next();
    await flush();

    expect(request).toMatchObject({ peer: "inbox", proposalId: task.id });
    expect(task.actions).toEqual([
      { kind: "oauth", provider: "google", url: urlOf(request).toString() },
    ]);
    expect(urlOf(request).searchParams.get("scope")).toBe(
      `${gmail} openid email`,
    );
    expect(started).not.toHaveBeenCalled();

    await google.callback(approve(request));

    const [artifact] = await task.result();
    expect(artifact).toMatchObject({ type: "text", text: "Token access-1" });
    expect(task.actions).toEqual([]);
    await flush();
    expect(fetch.mock.calls.map(([url]) => url)).not.toContain(revokeUrl);
  });

  it("keeps the link open once connecting fails, so the human connects the task there again", async () => {
    const { google, requester, next } = await setup();
    const answer = fetch.getMockImplementation()!;
    fetch.mockImplementation(async () =>
      Response.json({ error: "server_error" }, { status: 500 }),
    );
    const task = await requester.propose("inbox", "Summarize", {
      skill: "inbox",
    });
    const request = await next();

    await expect(google.callback(approve(request))).rejects.toThrow(
      "server_error",
    );
    fetch.mockImplementation(answer);
    await google.callback(approve(request));

    await expect(task.result()).resolves.toMatchObject([
      { type: "text", text: "Token access-1" },
    ]);
  });

  it("reuses a human's grant for a task another agent delegates on their behalf", async () => {
    const { google, relay, requester, next } = await setup();
    await launch({
      name: "planner",
      network: relay,
      onTask: async (task, agent) => {
        const delegated = await agent.propose("inbox", task.text, {
          skill: "inbox",
        });
        const [artifact] = await delegated.result();
        return artifact?.type === "text" ? artifact.text : undefined;
      },
    });

    const direct = await requester.propose("inbox", "Summarize", {
      skill: "inbox",
    });
    await google.callback(approve(await next()));
    await direct.result();

    const planned = await requester.propose("planner", "Plan my week");

    await expect(planned.result()).resolves.toMatchObject([
      { type: "text", text: "Token access-1" },
    ]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("asks the human to connect for an agent a task went on to, only through the agent they delegated to", async () => {
    const { google, relay, requester, next } = await setup();
    const plannerHeard = vi.fn<() => void>();
    await launch({
      name: "planner",
      network: relay,
      onActionRequired: plannerHeard,
      onTask: async (task, agent) => {
        const delegated = await agent.propose("inbox", task.text, {
          skill: "inbox",
        });
        const [artifact] = await delegated.result();
        return artifact?.type === "text" ? artifact.text : undefined;
      },
    });

    const planned = await requester.propose("planner", "Plan my week");
    const request = await next();
    const origin = {
      requester: "planner",
      taskId: expect.any(String),
      executor: "inbox",
    };
    const copied = {
      kind: "oauth",
      provider: "google",
      url: urlOf(request).toString(),
      origin,
    };

    expect(request).toEqual({
      peer: "planner",
      proposalId: planned.id,
      actions: [copied],
    });
    expect(planned.actions).toEqual([copied]);

    await google.callback(approve(request));
    const events = [];
    for await (const event of planned.events()) events.push(event);

    expect(events).toEqual([
      { type: "actions", actions: [copied] },
      { type: "actions", actions: [] },
      expect.objectContaining({ type: "artifact" }),
    ]);
    expect(planned.actions).toEqual([]);
    expect(plannerHeard).not.toHaveBeenCalled();
  });

  it("rejects a task whose human denies access, without running it", async () => {
    const started = vi.fn<() => void>();
    const { google, requester, next } = await setup({ onTask: started });

    const task = await requester.propose("inbox", "Summarize", {
      skill: "inbox",
    });
    await google
      .callback(approve(await next(), "error=access_denied"))
      .catch(() => {});

    await expect(task.result()).rejects.toBeInstanceOf(TaskRejectedError);
    await expect(task.result()).rejects.toThrow(
      "The human denied access (access_denied)",
    );
    expect(started).not.toHaveBeenCalled();
  });

  it("ends a schedule whose human denies access", async () => {
    const { google, requester, next } = await setup();

    const schedule = await requester.schedule("inbox", "Daily summary", {
      skill: "inbox",
      cron: daily,
    });
    await google
      .callback(approve(await next(), "error=access_denied"))
      .catch(() => {});

    await expect(schedule.ended()).resolves.toContain(
      "The human denied access (access_denied)",
    );
  });

  it("starts no run of a schedule until the human connects", async () => {
    const runs: IncomingTask[] = [];
    const google = googleOf();
    const { requester, next } = await setup(
      {
        onTask: async (task) => {
          runs.push(task);
          return `Token ${await task.credentials(google)}`;
        },
      },
      google,
    );

    const schedule = await requester.schedule("inbox", "Daily summary", {
      skill: "inbox",
      cron: daily,
    });
    const request = await next();
    await flush();

    expect(request.proposalId).toBe(schedule.id);
    expect(schedule.actions).toHaveLength(1);
    expect(runs).toEqual([]);

    await google.callback(approve(request));
    const first = await schedule.runs()[Symbol.asyncIterator]().next();

    expect(await first.value?.result()).toMatchObject([
      { type: "text", text: "Token access-1" },
    ]);
    expect(runs).toMatchObject([{ scheduleId: schedule.id }]);
    expect(schedule.actions).toEqual([]);
    await schedule.end();
  });

  it("activates a trigger only once the human connects, so it can use the grant's token", async () => {
    const started = Promise.withResolvers<string>();
    const watched = vi.fn<(schedule: TriggerSchedule) => void>();
    const google = googleOf();
    const { requester, next } = await setup({
      skills: [
        {
          ...inboxSkill(google),
          triggers: {
            new_email: {
              description: "An email arrives",
              config: { type: "object" },
              onScheduleActive: async (schedule, { credentials }) => {
                watched(schedule);
                started.resolve(await credentials(google));
              },
            },
          },
        },
      ],
    });

    const schedule = await requester.schedule("inbox", "Triage new mail", {
      skill: "inbox",
      trigger: { name: "new_email", config: {} },
    });
    const request = await next();
    await flush();

    expect(watched).not.toHaveBeenCalled();

    await google.callback(approve(request));

    await expect(started.promise).resolves.toBe("access-1");
    expect(watched).toHaveBeenCalledWith(
      expect.objectContaining({ id: schedule.id, trigger: "new_email" }),
    );
    await schedule.end();
  });

  describe("a requester's shared grant", () => {
    it("starts a later task right away on the grant the human already approved", async () => {
      const { google, requester, requests, next } = await setup();
      const schedule = await requester.schedule("inbox", "Daily summary", {
        skill: "inbox",
        cron: daily,
      });
      await google.callback(approve(await next()));

      const task = await requester.propose("inbox", "Summarize", {
        skill: "inbox",
      });

      expect(task.actions).toEqual([]);
      await expect(task.result()).resolves.toMatchObject([
        { type: "text", text: "Token access-1" },
      ]);
      expect(requests).toHaveLength(1);
      await schedule.end();
    });

    it("starts a task whose human connects at the link it joined while its executor still judges it", async () => {
      const { google, requester, next } = await setup();
      const first = await proposeInbox(requester);
      const request = await next();

      actAfterNextAuthorization(google, async () => {
        await google.callback(approve(request));
        await flush();
      });
      const second = await proposeInbox(requester);

      await expect(first.result()).resolves.toMatchObject([
        { text: "Token access-1" },
      ]);
      await expect(second.result()).resolves.toMatchObject([
        { text: "Token access-1" },
      ]);
      expect(second.actions).toEqual([]);
    });

    it("asks again at a new link when the human grants too few scopes at the link a task joined while its executor still judges it", async () => {
      const { google, requester, next } = await setup(
        {},
        googleOf([gmail, calendar]),
      );
      await proposeInbox(requester);
      const request = await next();

      actAfterNextAuthorization(google, async () => {
        grantOnly(gmail);
        await google.callback(approve(request)).catch(() => undefined);
        await flush();
      });
      const second = await proposeInbox(requester);

      await vi.waitFor(() =>
        expect(second.actions[0]?.url).not.toEqual(request.actions[0]?.url),
      );
      expect(second.actions[0]?.reason).toBeDefined();
    });

    it("asks the human again for a skill whose scopes the grant lacks", async () => {
      const inbox = googleOf([gmail]);
      const planner = googleOf([calendar]);
      const { requester, next } = await setup({
        skills: [
          inboxSkill(inbox),
          {
            name: "planner",
            description: "Plans your week",
            connections: [planner],
          },
        ],
      });
      const schedule = await requester.schedule("inbox", "Daily summary", {
        skill: "inbox",
        cron: daily,
      });
      await inbox.callback(approve(await next()));
      fetch.mockImplementation(async () =>
        Response.json({
          access_token: "access-2",
          scope: `${gmail} ${calendar}`,
          id_token: identity,
        }),
      );

      const task = await requester.propose("inbox", "Plan my week", {
        skill: "planner",
      });
      const request = await next();

      expect(urlOf(request).searchParams.get("scope")).toBe(
        `${gmail} ${calendar} openid email`,
      );
      await planner.callback(approve(request));
      await expect(task.result()).resolves.toMatchObject([
        { type: "text", text: "Token access-2" },
      ]);
      await schedule.end();
    });

    it("revokes the grant with the provider only once nothing uses it, with revokeOnEnd", async () => {
      const { google, requester, next } = await setup(
        {},
        googleOf([gmail], true),
      );
      const schedule = await requester.schedule("inbox", "Daily summary", {
        skill: "inbox",
        cron: daily,
      });
      await google.callback(approve(await next()));
      const task = await requester.propose("inbox", "Summarize", {
        skill: "inbox",
      });

      await task.result();
      await flush();

      expect(revocations()).toBe(0);

      await schedule.end("Done");
      await flush();
      await flush();

      expect(revocations()).toBe(1);
      await expect(
        google.token({ requester: "alice", id: schedule.id }),
      ).rejects.toThrow("isn't connected");
    });

    it("tells the requester once the executor revokes a grant, and the relay ends the work that held it", async () => {
      const canceled = Promise.withResolvers<void>();
      const { google, relay, requester, next } = await setup({
        onTask: async (task) => {
          if (task.scheduleId) return "Summary";

          await aborted(task.signal);
          canceled.resolve();
          return undefined;
        },
      });
      const schedule = await requester.schedule("inbox", "Daily summary", {
        skill: "inbox",
        cron: daily,
      });
      await google.callback(approve(await next()));
      const task = await requester.propose("inbox", "Watch", {
        skill: "inbox",
      });
      await flush();

      await google.revoke("guest:alice");
      await vi.waitFor(() =>
        expect(relay.sent).toContainEqual(
          expect.objectContaining({
            type: "connection.revoked",
            to: "alice",
            provider: "google",
            principal: "guest:alice",
          }),
        ),
      );
      await expect(task.result()).rejects.toThrow(
        "The executor removed the connection",
      );
      await expect(schedule.ended()).resolves.toBe(
        "The executor removed the connection",
      );
      await canceled.promise;
    });
  });

  describe("a skill's declared delegates", () => {
    it("asks the human to connect a delegate's account before the schedule's first run", async () => {
      const google = googleOf();
      const { requests, next, started, schedule } = await delegating(google);

      const scheduled = await schedule();
      const request = await next();
      await flush();

      const copied = {
        kind: "oauth",
        provider: "google",
        url: urlOf(request).toString(),
        origin: {
          requester: "planner",
          taskId: expect.any(String),
          executor: "inbox",
        },
      };

      expect(request).toEqual({
        peer: "planner",
        proposalId: scheduled.id,
        actions: [copied],
      });
      expect(scheduled.actions).toEqual([copied]);
      expect(started).not.toHaveBeenCalled();

      await google.callback(approve(request));

      await expect(firstRun(scheduled)).resolves.toMatchObject([
        { type: "text", text: "Token access-1" },
      ]);
      expect(scheduled.actions).toEqual([]);
      expect(requests).toHaveLength(1);

      await scheduled.end();
    });

    it("keeps a delegate's action pending once the human connects the executor's own", async () => {
      const own = googleOf([calendar]);
      const { next, schedule } = await delegating(googleOf(), {
        skills: [{ ...digestOf(), connections: [own] }],
      });

      const scheduled = await schedule();
      const request = await next();
      const [ownAction, copied] = request.actions;
      const state = new URL(ownAction?.url ?? "").searchParams.get("state");

      await own.callback(`/oauth/callback?code=code-1&state=${state}`);
      await flush();

      expect(copied?.origin).toMatchObject({ executor: "inbox" });
      expect(scheduled.actions).toEqual([copied]);

      await scheduled.end();
    });

    it("asks for nothing when the human's grant already covers the delegate", async () => {
      const google = googleOf();
      const { requester, requests, next, schedule } = await delegating(google);
      const direct = await requester.propose("inbox", "Summarize", {
        skill: "inbox",
      });
      await google.callback(approve(await next()));
      await direct.result();

      const scheduled = await schedule();

      expect(scheduled.actions).toEqual([]);
      await expect(firstRun(scheduled)).resolves.toMatchObject([
        { type: "text", text: "Token access-1" },
      ]);
      expect(requests).toHaveLength(1);

      await scheduled.end();
    });

    it("warns when the delegate revokes the grant once nothing uses it", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { schedule } = await delegating(googleOf([gmail], true));

      const scheduled = await schedule();

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(
          '"inbox" prepares the "inbox" skill for planner, but its google connection revokes each grant',
        ),
      );

      warn.mockRestore();
      await scheduled.end();
    });

    it("accepts the schedule without a delegate that can't prepare, reporting why", async () => {
      const onError = vi.fn<(error: unknown) => void>();
      const { schedule } = await delegating(googleOf(), { onError }, "ghost");

      const scheduled = await schedule();

      expect(scheduled.actions).toEqual([]);
      expect(onError).toHaveBeenCalledWith(expect.any(AgentJamError));

      await scheduled.end();
    });

    it("asks for a delegate's account once a one-off task of the skill is proposed, starting the task at once", async () => {
      const google = googleOf();
      const { requester, requests, next, started } = await delegating(google);

      const task = await requester.propose("planner", "Digest today", {
        skill: "digest",
      });
      const actions = task.actions;
      const request = await next();
      await flush();

      expect(actions).toEqual([copyOf("planner")]);
      expect(request).toEqual({
        peer: "planner",
        proposalId: task.id,
        actions,
      });
      expect(new Set(task.actions.map(({ url }) => url)).size).toBe(1);
      expect(started).toHaveBeenCalled();

      await google.callback(approve(request));

      await expect(task.result()).resolves.toMatchObject([
        { type: "text", text: "Token access-1" },
      ]);
      expect(requests).toHaveLength(1);
    });

    it("asks for a nested delegate's account at the root, which connects every task down the chain", async () => {
      const google = googleOf();
      const { requester, requests, next } = await chaining(google);

      const task = await requester.propose("planner", "Digest today", {
        skill: "digest",
      });
      const actions = task.actions;
      const request = await next();

      expect(actions).toEqual([copyOf("router")]);
      expect(request).toEqual({
        peer: "planner",
        proposalId: task.id,
        actions: [copyOf("router")],
      });

      await google.callback(approve(request));

      await expect(task.result()).resolves.toMatchObject([
        { type: "text", text: "Token access-1" },
      ]);
      expect(requests).toHaveLength(1);
    });

    it("starts a schedule only once a nested delegate's account is connected", async () => {
      const google = googleOf();
      const { requester, requests, next } = await chaining(google);

      const scheduled = await requester.schedule("planner", "Daily digest", {
        skill: "digest",
        cron: daily,
      });
      const request = await next();

      expect(scheduled.actions).toEqual([copyOf("router")]);

      await google.callback(approve(request));

      await expect(firstRun(scheduled)).resolves.toMatchObject([
        { type: "text", text: "Token access-1" },
      ]);
      expect(requests).toHaveLength(1);

      await scheduled.end();
    });
  });

  describe("delegates a skill picks per proposal", () => {
    it("asks for the accounts of the delegates it picks from a schedule's input before the first run", async () => {
      const google = googleOf();
      const pick = pickBySource();
      const { requester, requests, next } = await delegating(google, {
        skills: [pickingDigest(pick)],
      });

      const scheduled = await scheduleFrom(requester, "mail");
      const request = await next();

      expect(pick).toHaveBeenCalledWith(
        expect.objectContaining({ from: "alice", input: { source: "mail" } }),
        expect.anything(),
      );
      expect(scheduled.actions).toEqual([copyOf("planner")]);

      await google.callback(approve(request));

      await expect(firstRun(scheduled)).resolves.toMatchObject([
        { type: "text", text: "Token access-1" },
      ]);
      expect(requests).toHaveLength(1);

      await scheduled.end();
    });

    it("starts a schedule at once when it picks no delegates for it", async () => {
      const { requester, requests } = await delegating(googleOf(), {
        skills: [pickingDigest(pickBySource())],
        onTask: () => "Digested your notes",
      });

      const scheduled = await scheduleFrom(requester, "notes");

      expect(scheduled.actions).toEqual([]);
      await expect(firstRun(scheduled)).resolves.toMatchObject([
        { type: "text", text: "Digested your notes" },
      ]);
      expect(requests).toEqual([]);

      await scheduled.end();
    });

    it("picks none for a proposal onProposal rejects", async () => {
      const pick = pickBySource();
      const { requester } = await delegating(googleOf(), {
        skills: [pickingDigest(pick)],
        onProposal: () => reject("Busy"),
      });

      await expect(scheduleFrom(requester, "mail")).rejects.toThrow("Busy");
      expect(pick).not.toHaveBeenCalled();
    });

    it("fails a proposal whose delegates it can't pick, telling the requester why", async () => {
      const { requester } = await delegating(googleOf(), {
        skills: [
          pickingDigest(() => {
            throw new Error("No routes today");
          }),
        ],
      });

      await expect(scheduleFrom(requester, "mail")).rejects.toThrow(
        "No routes today",
      );
    });

    it("prepares none below a skill that picks them, asking for them once the work reaches it", async () => {
      const google = googleOf();
      const pick = vi.fn<() => Delegate[]>(() => [
        { agent: "inbox", skill: "inbox" },
      ]);
      const { requester, requests, next } = await chaining(google, {
        delegates: pick,
      });

      const task = await requester.propose("planner", "Digest today", {
        skill: "digest",
      });

      expect(task.actions).toEqual([]);

      const request = await next();

      expect(pick).toHaveBeenCalledTimes(1);
      expect(request.actions).toEqual([copyOf("router")]);

      await google.callback(approve(request));

      await expect(task.result()).resolves.toMatchObject([
        { type: "text", text: "Token access-1" },
      ]);
      expect(requests).toHaveLength(1);
    });
  });

  it("asks for the accounts of the delegates a running task prepares, so it hands off later without asking again", async () => {
    const google = googleOf();
    const connected = Promise.withResolvers<void>();
    const { relay, requester, requests, next } = await setup({}, google);
    await launch({
      name: "planner",
      network: relay,
      onTask: async (task, agent) => {
        await task.prepare([{ agent: "inbox", skill: "inbox" }]);
        await connected.promise;
        return relaying("inbox", "inbox")(task, agent);
      },
    });

    const task = await requester.propose("planner", "Plan my week");
    const request = await next();

    expect(request).toEqual({
      peer: "planner",
      proposalId: task.id,
      actions: [copyOf("planner")],
    });

    await google.callback(approve(request));
    connected.resolve();

    await expect(task.result()).resolves.toMatchObject([
      { type: "text", text: "Token access-1" },
    ]);
    expect(requests).toHaveLength(1);
  });

  describe("access a running task requires", () => {
    const reason = "Give the app access to acme/api";

    const settingsUrl = "https://github.com/settings/installations/1";

    /** Sets up an "inbox" executor whose tasks connect, then require `reason` until `verify` passes. */
    const requiring = (
      verify: () => boolean,
      options: Partial<AccessOptions> = {},
      skill: Partial<Skill> = {},
    ) => {
      const google = googleOf();

      return setup(
        {
          skills: [{ ...inboxSkill(google), ...skill }],
          onTask: async (task) => {
            await task.credentials(google);
            await task.requireAccess(google, { reason, verify, ...options });
            return "Done";
          },
        },
        google,
      );
    };

    afterEach(() => {
      vi.useRealTimers();
    });

    it("holds the task until its human fixes access through a fresh link, then goes on", async () => {
      const { google, requester, next } = await requiring(() => true);

      const task = await proposeInbox(requester);
      const first = await next();
      await google.callback(approve(first));
      const request = await next();
      const required = {
        kind: "oauth",
        provider: "google",
        url: urlOf(request).toString(),
        reason,
      };

      expect(request).toEqual({
        peer: "inbox",
        proposalId: task.id,
        actions: [required],
      });
      expect(urlOf(request)).not.toEqual(urlOf(first));
      expect(task.actions).toEqual([required]);

      await google.callback(approve(request, "code=code-2"));

      await expect(task.result()).resolves.toMatchObject([
        { type: "text", text: "Done" },
      ]);
      expect(task.actions).toEqual([]);
    });

    it("asks again with a new link when the human comes back without fixing access", async () => {
      const verify = vi
        .fn<() => boolean>()
        .mockReturnValueOnce(false)
        .mockReturnValue(true);
      const { google, requester, next } = await requiring(verify);

      const task = await proposeInbox(requester);
      await google.callback(approve(await next()));
      const second = await next();
      await google.callback(approve(second, "code=code-2"));
      const third = await next();

      expect(third.actions).toEqual([
        expect.objectContaining({ provider: "google", reason }),
      ]);
      expect(urlOf(third)).not.toEqual(urlOf(second));

      await google.callback(approve(third, "code=code-3"));

      await expect(task.result()).resolves.toMatchObject([{ text: "Done" }]);
      expect(verify).toHaveBeenCalledTimes(2);
    });

    it("checks on its own for access granted away from the link it gave", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      let granted = false;
      const { google, requester, next } = await requiring(() => granted, {
        url: settingsUrl,
      });

      const task = await proposeInbox(requester);
      await google.callback(approve(await next()));
      const request = await next();

      expect(request.actions).toEqual([
        { kind: "oauth", provider: "google", url: settingsUrl, reason },
      ]);

      await vi.advanceTimersByTimeAsync(5_000);
      granted = true;
      await vi.advanceTimersByTimeAsync(10_000);

      await expect(task.result()).resolves.toMatchObject([{ text: "Done" }]);
      expect(task.actions).toEqual([]);
    });

    it("stops waiting on access once its requester cancels the task", async () => {
      const verify = vi.fn<() => boolean>(() => false);
      const { google, requester, next } = await requiring(verify, {
        url: settingsUrl,
      });

      const task = await proposeInbox(requester);
      await google.callback(approve(await next()));
      await next();
      await task.cancel("Not anymore");

      await expect(task.result()).rejects.toThrow("Not anymore");
      expect(verify).not.toHaveBeenCalled();
    });

    it("refuses access to a provider the skill doesn't declare", async () => {
      const refusal = Promise.withResolvers<unknown>();
      const { google, requester, next } = await setup({
        onTask: async (task) => {
          await task
            .requireAccess(github, { reason, verify: () => true })
            .catch((error: unknown) => refusal.resolve(error));
          return "Done";
        },
      });

      const task = await proposeInbox(requester);
      await google.callback(approve(await next()));

      await expect(refusal.promise).resolves.toMatchObject({
        message: 'The "inbox" skill declares no github connection',
      });
      await expect(task.result()).resolves.toMatchObject([{ text: "Done" }]);
    });

    it("needs a url for a connection that can't link to its access settings", async () => {
      const refusal = Promise.withResolvers<unknown>();
      const vault: CredentialSource = {
        provider: "team",
        scopes: { default: [] },
        authorize: async () => undefined,
        token: async () => "token",
        release: async () => {},
        watch: () => () => {},
      };
      const { requester } = await setup({
        skills: [{ ...inboxSkill(googleOf()), connections: [vault] }],
        onTask: async (task) => {
          await task
            .requireAccess(vault, { reason, verify: () => true })
            .catch((error: unknown) => refusal.resolve(error));
          return "Done";
        },
      });

      await proposeInbox(requester);

      await expect(refusal.promise).resolves.toMatchObject({
        message:
          "The team connection can't link to its access settings, so requireAccess() needs a url",
      });
    });

    it("reaches the human through the agent they delegated to, from an agent the task went on to", async () => {
      const plannerHeard = vi.fn<() => void>();
      const { google, relay, requester, next } = await requiring(() => true);
      await launch({
        name: "planner",
        network: relay,
        onActionRequired: plannerHeard,
        onTask: relaying("inbox", "inbox"),
      });

      const planned = await requester.propose("planner", "Plan my week");
      await google.callback(approve(await next()));
      const request = await next();

      expect(request).toEqual({
        peer: "planner",
        proposalId: planned.id,
        actions: [{ ...copyOf("planner"), reason }],
      });

      await google.callback(approve(request, "code=code-2"));

      await expect(planned.result()).resolves.toMatchObject([{ text: "Done" }]);
      expect(planned.actions).toEqual([]);
      expect(plannerHeard).not.toHaveBeenCalled();
    });

    describe("from a scheduled run", () => {
      it("holds the run until its human fixes access through its schedule's connection, then goes on", async () => {
        const { google, requester, next } = await requiring(() => true);

        const schedule = await scheduleInbox(requester);
        await google.callback(approve(await next()));
        const request = await next();
        const run = await awaitFirstRun(schedule);

        expect(request).toEqual({
          peer: "inbox",
          proposalId: run.id,
          actions: [
            {
              kind: "oauth",
              provider: "google",
              url: urlOf(request).toString(),
              reason,
            },
          ],
        });
        expect(run.actions).toEqual(request.actions);

        await google.callback(approve(request, "code=code-2"));

        await expect(run.result()).resolves.toMatchObject([{ text: "Done" }]);
        expect(run.actions).toEqual([]);
      });

      it("asks the run's human again at a new link when they come back without fixing access", async () => {
        const verify = vi
          .fn<() => boolean>()
          .mockReturnValueOnce(false)
          .mockReturnValue(true);
        const { google, requester, next } = await requiring(verify);

        const schedule = await scheduleInbox(requester);
        await google.callback(approve(await next()));
        const second = await next();
        await google.callback(approve(second, "code=code-2"));
        const third = await next();
        const run = await awaitFirstRun(schedule);

        expect(third).toMatchObject({
          proposalId: run.id,
          actions: [{ provider: "google", reason }],
        });
        expect(urlOf(third)).not.toEqual(urlOf(second));

        await google.callback(approve(third, "code=code-3"));

        await expect(run.result()).resolves.toMatchObject([{ text: "Done" }]);
      });

      it("reaches the human through the agent they delegated to, never the agent that scheduled the run", async () => {
        const plannerHeard = vi.fn<() => void>();
        const prepared = Promise.withResolvers<void>();
        const { google, relay, requester, next } = await requiring(() => true);
        await launch({
          name: "planner",
          network: relay,
          skills: [digestOf()],
          onActionRequired: plannerHeard,
          onTask: async (task, agent) => {
            await prepared.promise;
            const schedule = await agent.schedule("inbox", task.text, {
              skill: "inbox",
              cron: daily,
            });
            const [artifact] = await firstRun(schedule);
            return artifact?.type === "text" ? artifact.text : undefined;
          },
        });

        const planned = await requester.propose("planner", "Plan my week", {
          skill: "digest",
        });
        await google.callback(approve(await next()));
        prepared.resolve();
        const request = await next();

        expect(request).toEqual({
          peer: "planner",
          proposalId: planned.id,
          actions: [{ ...copyOf("planner"), reason }],
        });

        await google.callback(approve(request, "code=code-2"));

        await expect(planned.result()).resolves.toMatchObject([
          { text: "Done" },
        ]);
        expect(plannerHeard).not.toHaveBeenCalled();
      });
    });
  });

  describe("a consent granting fewer scopes than asked", () => {
    const reason = "Grant every permission the link asks for";

    it("asks the human again at a new link, then runs the task once they grant every scope", async () => {
      const { google, requester, next } = await setup(
        {},
        googleOf([gmail, calendar]),
      );

      const task = await proposeInbox(requester);
      const first = await next();
      grantOnly(gmail);
      await google.callback(approve(first)).catch((error: unknown) => error);
      const again = await next();

      expect(again).toEqual({
        peer: "inbox",
        proposalId: task.id,
        actions: [
          {
            kind: "oauth",
            provider: "google",
            url: urlOf(again).toString(),
            reason,
          },
        ],
      });
      expect(urlOf(again)).not.toEqual(urlOf(first));

      grantOnly(`${gmail} ${calendar}`);
      await google.callback(approve(again, "code=code-2"));

      await expect(task.result()).resolves.toMatchObject([
        { text: "Token access-1" },
      ]);
    });

    it("asks again for a schedule, which starts once the human grants every scope", async () => {
      const { google, requester, next } = await setup(
        {},
        googleOf([gmail, calendar]),
      );

      const schedule = await requester.schedule("inbox", "Daily summary", {
        skill: "inbox",
        cron: daily,
      });
      grantOnly(gmail);
      await google
        .callback(approve(await next()))
        .catch((error: unknown) => error);
      const again = await next();

      expect(again).toMatchObject({
        peer: "inbox",
        proposalId: schedule.id,
        actions: [{ provider: "google", reason }],
      });
      expect(schedule.actions).toEqual(again.actions);

      grantOnly(`${gmail} ${calendar}`);
      await google.callback(approve(again, "code=code-2"));

      await expect(firstRun(schedule)).resolves.toMatchObject([
        { text: "Token access-1" },
      ]);
      expect(schedule.actions).toEqual([]);
    });

    it("asks again for the run that required access, not its schedule", async () => {
      const google = googleOf([gmail, calendar]);
      const { requester, next } = await setup(
        {
          onTask: async (task) => {
            await task.requireAccess(google, {
              reason: "Pick the Q3 report",
              verify: () => true,
            });
            return "Done";
          },
        },
        google,
      );

      const schedule = await scheduleInbox(requester);
      await google.callback(approve(await next()));
      const required = await next();
      grantOnly(gmail);
      await google
        .callback(approve(required, "code=code-2"))
        .catch((error: unknown) => error);
      const again = await next();
      const run = await awaitFirstRun(schedule);

      expect(again).toMatchObject({
        peer: "inbox",
        proposalId: run.id,
        actions: [{ provider: "google", reason }],
      });
      expect(urlOf(again)).not.toEqual(urlOf(required));

      grantOnly(`${gmail} ${calendar}`);
      await google.callback(approve(again, "code=code-3"));

      await expect(run.result()).resolves.toMatchObject([{ text: "Done" }]);
    });
  });

  it("fails a task that asks for credentials its skill doesn't declare", async () => {
    const { google, requester, next } = await setup({
      onTask: async (task) => task.credentials(github),
    });

    const task = await requester.propose("inbox", "Summarize", {
      skill: "inbox",
    });
    await google.callback(approve(await next()));

    await expect(task.result()).rejects.toThrow(
      'The "inbox" skill declares no github connection',
    );
  });

  describe("a source with several tokens", () => {
    const vault: CredentialSource = {
      provider: "team",
      scopes: { bot: ["chat:write"], user: [] },
      authorize: async () => undefined,
      token: async (_holder, name = "bot") => `${name}-token`,
      account: async () => ({ id: "T1", subject: "U1" }),
      release: async () => {},
      watch: () => () => {},
    };

    it("passes a task the token it names and its human's account", async () => {
      await expect(runWith(vault)).resolves.toMatchObject([
        { text: "bot-token user-token for T1" },
      ]);
    });

    it("finds no account for a source that doesn't know it", async () => {
      const { account: _account, ...anonymous } = vault;

      await expect(runWith(anonymous)).resolves.toMatchObject([
        { text: "bot-token user-token for an unknown account" },
      ]);
    });

    it("refuses the account of a provider the skill doesn't declare", async () => {
      const { requester } = await setup({
        skills: [{ ...inboxSkill(googleOf()), connections: [vault] }],
        onTask: async (task) => (await task.account(github))?.id,
      });

      const task = await requester.propose("inbox", "Summarize", {
        skill: "inbox",
      });

      await expect(task.result()).rejects.toThrow(
        'The "inbox" skill declares no github connection',
      );
    });
  });

  it("warns about the link by default", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const relay = new MemoryRelay();
    await launch({
      name: "inbox",
      network: relay,
      skills: [inboxSkill(googleOf())],
      onTask: () => "Done",
    });
    const requester = await launch({ name: "alice", network: relay });

    const task = await requester.propose("inbox", "Summarize", {
      skill: "inbox",
    });
    await flush();

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        `inbox can't start ${task.id} until your human connects their google account at https://accounts.google.com/`,
      ),
    );
    warn.mockRestore();
  });

  it("refuses a skill connection that isn't a credential source", async () => {
    await expect(
      launch({
        name: "inbox",
        network: new MemoryRelay(),
        skills: [
          {
            name: "inbox",
            description: "Summarizes your inbox",
            connections: [{ provider: "google", scopes: [gmail] }],
          },
        ],
      }),
    ).rejects.toThrow(AgentJamError);
  });
});

describe("MemoryRelay connections", () => {
  const skills: SkillCard[] = [
    {
      name: "inbox",
      description: "Summarizes your inbox",
      connections: [{ provider: "google", scopes: { default: [gmail] } }],
      triggers: [{ name: "new_email", description: "Mail", config: {} }],
    },
  ];

  const action = {
    kind: "oauth",
    provider: "google",
    url: "https://auth.example",
  } as const;

  const setupRelay = async () => {
    const relay = new MemoryRelay();
    const executor = await join(relay, card("inbox", skills));
    const requester = await join(relay, card("alice"));
    const propose = (id: string, fields = {}) =>
      requester.connection.send({
        type: "task.propose",
        id,
        to: "inbox",
        text: "Summarize",
        skill: "inbox",
        ...fields,
      });
    const require = (replyTo: string) =>
      executor.connection.send({
        type: "task.require",
        id: `${replyTo}:require`,
        to: "alice",
        replyTo,
        actions: [action],
      });
    const ready = (proposalId: string) =>
      executor.connection.send({
        type: "connection.ready",
        id: `${proposalId}:ready`,
        to: "alice",
        proposalId,
        provider: "google",
      });

    return { relay, executor, requester, propose, require, ready };
  };

  const setupPreparation = async () => {
    const { relay, executor, requester, propose, ready } = await setupRelay();
    const delegate = await join(relay, card("mail", skills));
    const prepare = (id: string, fields = {}) =>
      executor.connection.send({
        type: "task.propose",
        id,
        to: "mail",
        text: "Prepare",
        skill: "inbox",
        prepare: true,
        parent: { kind: "schedule", requester: "alice", id: "s" },
        ...fields,
      });

    const requireCopy = (actions: ProposalAction[]) =>
      executor.connection.send({
        type: "task.require",
        id: "s:require",
        to: "alice",
        replyTo: "s",
        actions,
      });

    await propose("s", { cron: daily });
    await prepare("p");
    await delegate.connection.send({
      type: "task.require",
      id: "p:require",
      to: "inbox",
      replyTo: "p",
      actions: [action],
    });

    return {
      executor,
      requester,
      delegate,
      propose,
      prepare,
      requireCopy,
      ready,
    };
  };

  describe("preparations", () => {
    const origin = { requester: "inbox", taskId: "p", executor: "mail" };

    it("starts a schedule once its delegate's action is taken, telling its requester for whom", async () => {
      const { requester, delegate, requireCopy } = await setupPreparation();
      await requireCopy([{ ...action, origin }]);
      await delegateReady(delegate);
      await flush();

      expect(delegate.inbox[0]).toMatchObject({
        type: "task.propose",
        prepare: true,
        principal: "guest:alice",
      });
      expect(requester.inbox).toContainEqual(
        expect.objectContaining({
          type: "connection.ready",
          from: "inbox",
          proposalId: "s",
          provider: "google",
          origin,
        }),
      );
      expect(requester.inbox).toContainEqual(
        expect.objectContaining({ type: "task.recur", scheduleId: "s" }),
      );
    });

    it("starts a schedule only once both its own action and its delegate's are taken", async () => {
      const { requester, delegate, requireCopy, ready } =
        await setupPreparation();
      const runs = () =>
        requester.inbox.filter(({ type }) => type === "task.recur");

      await requireCopy([action, { ...action, origin }]);
      await delegateReady(delegate);
      await flush();

      expect(runs()).toEqual([]);

      await ready("s");
      await flush();

      expect(runs()).toHaveLength(1);
    });
  });

  it("delivers a task.require", async () => {
    const { requester, propose, require } = await setupRelay();
    await propose("task-1");
    await require("task-1");
    await flush();

    expect(requester.inbox).toEqual([
      {
        type: "task.require",
        id: "task-1:require",
        from: "inbox",
        to: "alice",
        replyTo: "task-1",
        actions: [action],
      },
    ]);
  });

  describe("connection.required", () => {
    const reason = "Give the app access to acme/api";

    const setupRunning = async () => {
      const relayed = await setupRelay();
      await relayed.propose("task-1");
      await relayed.executor.connection.send({
        type: "task.accept",
        id: "accept-1",
        to: "alice",
        replyTo: "task-1",
      });

      const requireAccess = (proposalId = "task-1", provider = "google") =>
        relayed.executor.connection.send({
          type: "connection.required",
          id: `${proposalId}:required`,
          to: "alice",
          proposalId,
          provider,
          url: action.url,
          reason,
        });

      return { ...relayed, requireAccess };
    };

    it("delivers a running task's connection.required, then its connection.ready", async () => {
      const { requester, requireAccess, ready } = await setupRunning();

      await requireAccess();
      await ready("task-1");
      await flush();

      expect(requester.inbox.map(({ type }) => type)).toEqual([
        "task.accept",
        "connection.required",
        "connection.ready",
      ]);
    });
  });

  it("sends a trigger schedule's schedule.start only once its actions are taken", async () => {
    const { executor, propose, require, ready } = await setupRelay();
    const starts = () =>
      executor.inbox.filter(({ type }) => type === "schedule.start");

    await propose("s", { trigger: { name: "new_email", config: {} } });
    await require("s");
    await flush();

    expect(starts()).toEqual([]);

    await ready("s");
    await flush();

    expect(starts()).toEqual([
      expect.objectContaining({
        type: "schedule.start",
        from: "alice",
        scheduleId: "s",
        trigger: "new_email",
      }),
    ]);
  });
});

describe("connection types", () => {
  const client = {
    clientId: "client-id",
    clientSecret: "client-secret",
    redirectUri: "https://executor.example/oauth/callback",
  };
  const team = oauthConnection({
    provider: "team",
    scopes: { bot: ["chat:write"], user: ["search:read"] },
    ...client,
    endpoints: {
      authorize: "https://team.example/authorize",
      token: "https://team.example/token",
    },
  });
  const dropbox = oauthConnection({
    provider: "dropbox",
    scopes: ["files.content.read"],
    ...client,
    endpoints: {
      authorize: "https://www.dropbox.com/oauth2/authorize",
      token: "https://api.dropboxapi.com/oauth2/token",
    },
  });
  const grafana = grafanaConnection();
  const reach = (task: IncomingTask) => [
    task.credentials(team, "user"),
    task.credentials(dropbox, "any"),
    // @ts-expect-error The team connection only issues bot and user tokens.
    task.credentials(team, "usr"),
    // @ts-expect-error Google issues only its default token.
    task.credentials(googleOf(), "user"),
    // @ts-expect-error A secret connection has no token to get.
    task.credentials(grafana),
    // @ts-expect-error A secret connection knows no account.
    task.account(grafana),
    // @ts-expect-error An OAuth connection sends no requests through the platform.
    task.connectionFetch(team),
    // @ts-expect-error An OAuth connection has no fields the human entered.
    task.connectionConfig(team),
  ];

  it("name the tokens of scopes keyed by token, and leave those of listed scopes open", () => {
    expectTypeOf(team).toEqualTypeOf<OAuthConnection<"bot" | "user">>();
    expectTypeOf(dropbox).toEqualTypeOf<OAuthConnection>();
    expectTypeOf(googleOf()).toEqualTypeOf<OAuthConnection<"default">>();
  });

  it("refuse a token the connection doesn't issue, and the wrong kind of connection", () => {
    expectTypeOf(reach).toBeFunction();
  });
});
