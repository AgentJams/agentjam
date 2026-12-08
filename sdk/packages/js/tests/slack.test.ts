import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CredentialSource,
  IncomingTask,
  OAuthConnection,
  OutgoingTask,
  SourceRequest,
  TriggerContext,
  TriggerSchedule,
} from "../src/index.js";
import {
  AccessRequiredError,
  AgentJamError,
  MemoryRelay,
} from "../src/index.js";
import type { SlackConnectionOptions } from "../src/platforms/slack.js";
import {
  slackConnection,
  slackEvents,
  slackProfile,
  slackTriggers,
} from "../src/platforms/slack.js";
import { BoundGrants } from "./boundGrants.js";
import { bodyText, drain, launch } from "./helpers.js";

const signingSecret = "signing-secret";

const tokenUrl = "https://slack.com/api/oauth.v2.access";

const revokeUrl = "https://slack.com/api/auth.revoke";

const grant = { requester: "alice", id: "s1", principal: "alice@acme.com" };

const client = { clientId: "client-id", clientSecret: "client-secret" };

const issued = (overrides: Record<string, unknown> = {}) =>
  Response.json({
    ok: true,
    access_token: "xoxb-1",
    token_type: "bot",
    scope: "chat:write,channels:history",
    bot_user_id: "UBOT",
    app_id: "A1",
    team: { id: "T1", name: "Acme" },
    enterprise: null,
    is_enterprise_install: false,
    authed_user: {
      id: "U1",
      scope: "search:read",
      access_token: "xoxp-1",
      token_type: "user",
      refresh_token: "xoxe-user-1",
      expires_in: 43_200,
    },
    ...overrides,
  });

const formOf = (init: RequestInit | undefined) =>
  Object.fromEntries(new URLSearchParams(bodyText(init)));

/** Signs `payload` as Slack would, `ageSeconds` ago. */
const signed = (
  payload: Record<string, unknown>,
  ageSeconds = 0,
  secret = signingSecret,
): SourceRequest => {
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000) - ageSeconds);
  const digest = createHmac("sha256", secret)
    .update(`v0:${timestamp}:${body}`)
    .digest("hex");

  return {
    headers: {
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": `v0=${digest}`,
    },
    body,
  };
};

const callback = (
  event: Record<string, unknown>,
  fields: Record<string, unknown> = {},
) => ({
  type: "event_callback",
  event_id: "Ev1",
  team_id: "T1",
  api_app_id: "A1",
  authorizations: [{ team_id: "T1", user_id: "UBOT", is_bot: true }],
  event,
  ...fields,
});

const channelMessage = {
  type: "message",
  channel: "C9",
  channel_type: "channel",
  user: "U2",
  text: "Can someone review the launch plan?",
  ts: "1700000000.000100",
};

const receive = (request: SourceRequest) =>
  slackEvents({ signingSecret }).receive(request);

const eventsOf = async (payload: Record<string, unknown>) =>
  (await receive(signed(payload))).events;

const workspaceAccount: CredentialSource = {
  provider: "slack",
  scopes: { bot: ["channels:history"] },
  authorize: async () => undefined,
  token: async () => "xoxb-1",
  release: async () => {},
  watch: () => () => {},
};

/** A context whose account through `workspaceAccount` is `account`, for calling a trigger's hook directly. */
const contextOf = (account?: {
  id: string;
  subject?: string;
}): TriggerContext => ({
  fire: async () => {},
  credentials: (async (_connection: CredentialSource) =>
    "xoxb-1") as TriggerContext["credentials"],
  account: async (connection) =>
    connection === workspaceAccount ? account : undefined,
  connectionFetch: () => fetch,
  connectionConfig: async () => ({}),
});

const scheduleOf = (config: Record<string, unknown> = {}): TriggerSchedule => ({
  id: "s1",
  from: "alice",
  principal: "guest:alice",
  text: "Answer questions",
  skill: "assistant",
  trigger: "message",
  config,
});

const setup = (
  scopes: SlackConnectionOptions["scopes"] = {
    bot: ["chat:write", "channels:history"],
    user: ["search:read"],
  },
) =>
  new BoundGrants({ principal: grant.principal }).bind(
    slackConnection({
      scopes,
      ...client,
      redirectUri: "https://assistant.example/oauth/slack",
    }),
  );

const connect = async (connection: OAuthConnection) => {
  const url = new URL((await connection.authorize(grant)) ?? "");
  const state = url.searchParams.get("state") ?? "";

  return connection.callback(`/oauth/slack?code=code-1&state=${state}`);
};

describe("slackConnection", () => {
  const fetch = vi.fn<typeof globalThis.fetch>();

  beforeEach(() => {
    fetch.mockReset();
    fetch.mockImplementation(async (url) =>
      url === revokeUrl ? Response.json({ ok: true }) : issued(),
    );
    vi.stubGlobal("fetch", fetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("requests the bot and user scopes comma-separated, without PKCE", async () => {
    const url = new URL((await setup().authorize(grant)) ?? "");

    expect(url.origin + url.pathname).toBe(
      "https://slack.com/oauth/v2/authorize",
    );
    expect(url.searchParams.get("scope")).toBe("chat:write,channels:history");
    expect(url.searchParams.get("user_scope")).toBe("search:read");
    expect(url.searchParams.has("code_challenge")).toBe(false);
  });

  it("leaves out the user scopes when only the bot token is requested", async () => {
    const connection = setup({ bot: ["chat:write"] });

    const url = new URL((await connection.authorize(grant)) ?? "");

    expect(url.searchParams.get("scope")).toBe("chat:write");
    expect(url.searchParams.has("user_scope")).toBe(false);
  });

  it("reads both tokens and the workspace from one consent", async () => {
    const connection = setup();

    await connect(connection);

    await expect(connection.token(grant)).resolves.toBe("xoxb-1");
    await expect(connection.token(grant, "user")).resolves.toBe("xoxp-1");
    await expect(connection.account(grant)).resolves.toEqual({
      id: "T1",
      subject: "U1",
      name: "Acme",
      details: { botUserId: "UBOT", appId: "A1" },
    });

    expect(fetch).toHaveBeenCalledWith(tokenUrl, expect.anything());
  });

  it("reads an organization-wide install as the organization's account", async () => {
    fetch.mockResolvedValueOnce(
      issued({
        team: null,
        enterprise: { id: "E1", name: "Acme Corp" },
        is_enterprise_install: true,
      }),
    );
    const connection = setup();

    await connect(connection);

    await expect(connection.account(grant)).resolves.toMatchObject({
      id: "E1",
      name: "Acme Corp",
    });
  });

  it("refreshes the user token from a response that holds it at the top level", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const connection = setup();
    await connect(connection);
    vi.advanceTimersByTime(43_200_000);

    fetch.mockResolvedValueOnce(
      Response.json({
        ok: true,
        access_token: "xoxp-2",
        token_type: "user",
        scope: "search:read",
        refresh_token: "xoxe-user-2",
        expires_in: 43_200,
      }),
    );

    await expect(connection.token(grant, "user")).resolves.toBe("xoxp-2");
    await expect(connection.token(grant)).resolves.toBe("xoxb-1");

    expect(formOf(fetch.mock.calls.at(-1)?.[1])).toMatchObject({
      grant_type: "refresh_token",
      refresh_token: "xoxe-user-1",
    });
  });

  it("asks the human to connect again when Slack says the refresh token is invalid", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const connection = setup();
    await connect(connection);
    vi.advanceTimersByTime(43_200_000);

    fetch.mockResolvedValueOnce(
      Response.json({ ok: false, error: "invalid_refresh_token" }),
    );

    await expect(connection.token(grant, "user")).rejects.toBeInstanceOf(
      AccessRequiredError,
    );
  });

  it("refuses a consent Slack answers with an error and a successful status", async () => {
    fetch.mockResolvedValueOnce(
      Response.json({ ok: false, error: "invalid_code" }),
    );

    await expect(connect(setup())).rejects.toThrow("invalid_code");
  });

  it("refuses a response with neither token", async () => {
    fetch.mockResolvedValueOnce(
      Response.json({
        ok: true,
        team: { id: "T1" },
        authed_user: { id: "U1" },
      }),
    );

    await expect(connect(setup())).rejects.toThrow(
      "Slack's token response has no bot or user token",
    );
  });

  it("revokes each token with auth.revoke, trying again when Slack refuses", async () => {
    const connection = setup();
    await connect(connection);

    fetch.mockResolvedValueOnce(Response.json({ ok: false, error: "nope" }));
    await connection.revoke(grant.principal);

    const revocations = fetch.mock.calls.filter(([url]) => url === revokeUrl);
    expect(revocations.map(([, init]) => init?.headers)).toEqual([
      { authorization: "Bearer xoxb-1" },
      { authorization: "Bearer xoxb-1" },
      { authorization: "Bearer xoxp-1" },
    ]);
  });

  it("refuses a revocation Slack answers with an error", async () => {
    fetch.mockResolvedValueOnce(Response.json({ ok: false, error: "nope" }));

    await expect(
      slackProfile.revokeTokens({ accessToken: "xoxb-1" }, client),
    ).rejects.toThrow("Slack refused to revoke the token: nope");
  });
});

describe("slackEvents", () => {
  it("answers Slack's URL check with its challenge", async () => {
    const { response, events } = await receive(
      signed({ type: "url_verification", challenge: "abc123" }),
    );

    expect(response).toEqual({
      status: 200,
      headers: { "content-type": "text/plain" },
      body: "abc123",
    });
    expect(events).toEqual([]);
  });

  it.each([
    ["a wrong signature", signed(callback(channelMessage), 0, "other-secret")],
    [
      "a replayed request over 5 minutes old",
      signed(callback(channelMessage), 301),
    ],
    [
      "no signature",
      { headers: {}, body: JSON.stringify(callback(channelMessage)) },
    ],
  ])("refuses %s", async (_case, request) => {
    await expect(receive(request)).resolves.toEqual({
      response: { status: 401, body: "Invalid Slack signature" },
      events: [],
    });
  });

  it("reads a channel message under its channel's key and every channel's", async () => {
    const { response, events } = await receive(
      signed(callback(channelMessage)),
    );

    expect(response).toEqual({ status: 200 });
    expect(events).toEqual([
      {
        type: "event",
        eventKeys: ["slack:T1:message:C9", "slack:T1:message"],
        event: {
          id: "Ev1",
          summary: "New Slack message from U2 in C9",
          data: {
            channel: "C9",
            ts: "1700000000.000100",
            user: "U2",
            text: "Can someone review the launch plan?",
            team: "T1",
          },
        },
      },
    ]);
  });

  it("keeps a reply's thread", async () => {
    const reply = { ...channelMessage, thread_ts: "1699999999.000001" };

    const [event] = await eventsOf(callback(reply));

    expect(event).toMatchObject({
      event: { data: { thread_ts: "1699999999.000001" } },
    });
  });

  it("reads a mention under the mention keys", async () => {
    const mention = {
      ...channelMessage,
      type: "app_mention",
      text: "<@UBOT> hi",
    };

    await expect(eventsOf(callback(mention))).resolves.toMatchObject([
      {
        eventKeys: ["slack:T1:mention:C9", "slack:T1:mention"],
        event: { summary: "U2 mentioned the app in C9" },
      },
    ]);
  });

  it("reads a direct message under its sender's key", async () => {
    const direct = { ...channelMessage, channel: "D1", channel_type: "im" };

    await expect(eventsOf(callback(direct))).resolves.toMatchObject([
      {
        eventKeys: ["slack:T1:directMessage:U2"],
        event: { summary: "Direct message from U2" },
      },
    ]);
  });

  it("files an organization-wide install's events under the organization", async () => {
    const payload = callback(channelMessage, {
      enterprise_id: "E1",
      authorizations: [
        { user_id: "UBOT", is_bot: true, is_enterprise_install: true },
      ],
    });

    await expect(eventsOf(payload)).resolves.toMatchObject([
      { eventKeys: ["slack:E1:message:C9", "slack:E1:message"] },
    ]);
  });

  it.each([
    ["the app's bot user", { user: "UBOT" }],
    ["the app's bot", { user: undefined, bot_id: "B1", app_id: "A1" }],
  ])("leaves out a message from %s", async (_case, fields) => {
    await expect(
      eventsOf(callback({ ...channelMessage, ...fields })),
    ).resolves.toEqual([]);
  });

  it.each([
    ["an edit", "message_changed"],
    ["a deletion", "message_deleted"],
  ])("files %s only under its own type's keys", async (_case, subtype) => {
    const events = await eventsOf(callback({ ...channelMessage, subtype }));

    expect(events).toMatchObject([
      { eventKeys: [`slack:T1:${subtype}`, `slack:T1:${subtype}:C9`] },
    ]);
  });

  it("keeps a message from another app's bot", async () => {
    const other = { ...channelMessage, bot_id: "B2", app_id: "A2", user: "U3" };

    await expect(eventsOf(callback(other))).resolves.toHaveLength(1);
  });

  it("reports an uninstall as the workspace's revoked account", async () => {
    await expect(
      eventsOf(callback({ type: "app_uninstalled" })),
    ).resolves.toEqual([
      {
        type: "revoked",
        provider: "slack",
        id: "T1",
        reason: "The workspace uninstalled the Slack app",
      },
    ]);
  });

  it("reports revoked user tokens for each human, and a revoked bot token for the workspace", async () => {
    const users = { type: "tokens_revoked", tokens: { oauth: ["U1", "U2"] } };
    const bot = {
      type: "tokens_revoked",
      tokens: { oauth: ["U1"], bot: ["UBOT"] },
    };

    await expect(eventsOf(callback(users))).resolves.toEqual([
      expect.objectContaining({ id: "T1", subject: "U1" }),
      expect.objectContaining({ id: "T1", subject: "U2" }),
    ]);
    await expect(eventsOf(callback(bot))).resolves.toEqual([
      {
        type: "revoked",
        provider: "slack",
        id: "T1",
        reason: "Slack revoked the app's bot token",
      },
    ]);
  });

  it("files other event types under the keys map assigns, dropping them without", async () => {
    const star = { type: "star_added", user: "U2", item: { type: "file" } };
    const source = slackEvents({
      signingSecret,
      map: (event, account) => [`slack:${account}:star:${String(event.user)}`],
    });

    const { events } = await source.receive(signed(callback(star)));

    expect(events).toEqual([
      {
        type: "event",
        eventKeys: ["slack:T1:star:U2"],
        event: { id: "Ev1", summary: "Slack star_added event", data: star },
      },
    ]);
    await expect(eventsOf(callback(star))).resolves.toEqual([]);
  });

  it("files an event type with a trigger under both its own keys and the ones map assigns", async () => {
    const reaction = { type: "reaction_added", user: "U2", reaction: "eyes" };
    const source = slackEvents({
      signingSecret,
      map: (event, account) => [
        `slack:${account}:reaction:${String(event.reaction)}`,
      ],
    });

    const { events } = await source.receive(signed(callback(reaction)));

    expect(events).toMatchObject([
      { eventKeys: ["slack:T1:reaction:eyes"] },
      { eventKeys: ["slack:T1:reaction_added"] },
    ]);
  });

  it.each([
    ["another kind of request", { type: "app_rate_limited", team_id: "T1" }],
    [
      "a callback without an event id",
      callback(channelMessage, { event_id: undefined }),
    ],
  ])("reads no events from %s", async (_case, payload) => {
    await expect(eventsOf(payload)).resolves.toEqual([]);
  });
});

describe("slackTriggers", () => {
  const workspace = { id: "T1", subject: "U1" };
  const triggers = slackTriggers(workspaceAccount);

  it.each([
    ["message", { channel: "C9" }, ["slack:T1:message:C9"]],
    ["message", {}, ["slack:T1:message"]],
    ["mention", { channel: "C9" }, ["slack:T1:mention:C9"]],
    ["mention", {}, ["slack:T1:mention"]],
    ["directMessage", {}, ["slack:T1:directMessage:U1"]],
  ] as const)(
    "subscribe a %s schedule configured %o to %o",
    async (name, config, eventKeys) => {
      await expect(
        triggers[name].onScheduleActive(
          scheduleOf(config),
          contextOf(workspace),
        ),
      ).resolves.toEqual({ eventKeys });
    },
  );

  it("refuse a schedule without a Slack account", async () => {
    await expect(
      triggers.message.onScheduleActive(scheduleOf(), contextOf()),
    ).rejects.toBeInstanceOf(AgentJamError);
  });

  it("refuse to watch direct messages for an account that names no human", async () => {
    await expect(
      triggers.directMessage.onScheduleActive(
        scheduleOf(),
        contextOf({ id: "T1" }),
      ),
    ).rejects.toThrow("names no human");
  });
});

describe("a Slack agent", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs each watching schedule on a channel message, with what it needs to reply in the thread", async () => {
    const executed: IncomingTask[] = [];
    const slack: CredentialSource = {
      provider: "slack",
      scopes: { bot: ["channels:history", "chat:write"] },
      authorize: async () => undefined,
      token: async () => "xoxb-1",
      account: async () => ({ id: "T1", subject: "U1" }),
      release: async () => {},
      watch: () => () => {},
    };
    const relay = new MemoryRelay();
    const assistant = await launch({
      name: "assistant",
      network: relay,
      skills: [
        {
          name: "assistant",
          description: "Answers questions in Slack",
          triggers: slackTriggers(slack),
          connections: [slack],
        },
      ],
      onTask: (task) => {
        executed.push(task);
        return "Replied in the thread";
      },
    });
    const alice = await launch({ name: "alice", network: relay });

    const schedule = await alice.schedule(
      "assistant",
      "Answer questions in #launch",
      {
        skill: "assistant",
        trigger: { name: "message", config: { channel: "C9" } },
      },
    );
    const runs: OutgoingTask[] = [];
    void drain(schedule.runs(), runs);
    await vi.advanceTimersByTimeAsync(0);
    const response = await assistant.receiveEvents(
      slackEvents({ signingSecret }),
      signed(callback(channelMessage)),
    );
    await vi.advanceTimersByTimeAsync(0);

    expect(response).toEqual({ status: 200 });
    expect(executed.map(({ event }) => event?.data)).toEqual([
      {
        channel: "C9",
        ts: "1700000000.000100",
        user: "U2",
        text: "Can someone review the launch plan?",
        team: "T1",
      },
    ]);
    expect(runs.map(({ event }) => event)).toEqual([
      { id: "Ev1", summary: "New Slack message from U2 in C9" },
    ]);
  });
});
