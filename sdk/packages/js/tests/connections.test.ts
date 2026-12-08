import { createHash } from "node:crypto";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  vi,
} from "vitest";
import { Readiness } from "../src/connections.js";
import type {
  ConnectionEvent,
  ConnectionGrant,
  ConnectionScopes,
  OAuthConnection,
  OAuthPresetOptions,
} from "../src/index.js";
import {
  AccessRequiredError,
  AlreadyConnectedError,
  ConnectionRevokedError,
  oauthConnection,
} from "../src/index.js";
import type { OAuthProfile, TokenResponse } from "../src/oauth.js";
import { constructStandardProfile, parseStandardToken } from "../src/oauth.js";
import {
  githubAppConnection,
  githubConnection,
  githubProfile,
} from "../src/platforms/github.js";
import { googleConnection } from "../src/platforms/google.js";
import { UnknownStateError } from "../src/vaults/vault.js";
import { BoundGrants } from "./boundGrants.js";
import { bodyText, idTokenOf } from "./helpers.js";

const gmail = "https://www.googleapis.com/auth/gmail.readonly";

const calendar = "https://www.googleapis.com/auth/calendar.readonly";

const tokenUrl = "https://oauth2.googleapis.com/token";

const revokeUrl = "https://oauth2.googleapis.com/revoke";

const userinfoUrl = "https://openidconnect.googleapis.com/v1/userinfo";

const principal = "alice@example.com";

const grant = { requester: "planner", id: "task-1", principal };

const second = { requester: "planner", id: "task-2", principal };

const hour = 60 * 60_000;

const formOf = (init: RequestInit | undefined) =>
  Object.fromEntries(new URLSearchParams(bodyText(init)));

const issued = (overrides: Record<string, unknown> = {}) =>
  Response.json({
    access_token: "access-1",
    refresh_token: "refresh-1",
    expires_in: 3600,
    scope: gmail,
    id_token: idTokenOf({ sub: "1234", email: principal }),
    ...overrides,
  });

const client = {
  clientId: "client-id",
  clientSecret: "client-secret",
  redirectUri: "https://executor.example/oauth/callback",
};

const grantsOf = () => new BoundGrants({ principals: { "task-9": "bob" } });

const observe = (connection: OAuthConnection, grants: BoundGrants) => {
  const events: ConnectionEvent[] = [];

  grants.bind(connection);
  connection.watch((event) => events.push(event));
  return { connection, grants, events };
};

type SetupOptions = Partial<OAuthPresetOptions> & { scopes?: string[] };

const setup = (options: SetupOptions = {}, grants = grantsOf()) =>
  observe(googleConnection({ scopes: [gmail], ...client, ...options }), grants);

/** Returns the callback URL the provider redirects the human to after they open `authUrl`. */
const redirectOf = (authUrl: string | undefined, query = "code=code-1") => {
  if (authUrl === undefined) throw new Error("Expected an authorization URL");

  const state = new URL(authUrl).searchParams.get("state") ?? "";
  return `/oauth/callback?${query}&state=${state}`;
};

/** Authorizes `connected` and returns the callback URL of the human's consent. */
const consent = async (
  connection: OAuthConnection,
  query?: string,
  connected: ConnectionGrant = grant,
) => redirectOf(await connection.authorize(connected), query);

const connect = async (
  connection: OAuthConnection,
  connected: ConnectionGrant = grant,
) => connection.callback(await consent(connection, undefined, connected));

const alice = { id: "1234", name: principal };

const ready = (connected: ConnectionGrant) => ({
  type: "ready",
  provider: "google",
  grant: connected,
  account: alice,
});

const githubToken = "https://github.com/login/oauth/access_token";

const githubRevoke = "https://api.github.com/applications/client-id/grant";

const githubIssued = (overrides: Record<string, unknown> = {}) =>
  Response.json({
    access_token: "gho_1",
    token_type: "bearer",
    scope: "repo",
    ...overrides,
  });

const setupGithub = (options: SetupOptions = {}) =>
  observe(
    githubConnection({ scopes: ["repo"], ...client, ...options }),
    grantsOf(),
  );

const setupGithubApp = (options: Partial<OAuthPresetOptions> = {}) =>
  observe(
    githubAppConnection({ slug: "triager", ...client, ...options }),
    grantsOf(),
  );

type ProfileOptions = Partial<OAuthPresetOptions> & {
  provider: string;
  profile: OAuthProfile;
  scopes: ConnectionScopes;
};

const setupProfile = (options: ProfileOptions, grants = grantsOf()) =>
  observe(oauthConnection({ ...client, ...options }), grants);

const chatEndpoints = {
  authorize: "https://chat.example/oauth/authorize",
  token: "https://chat.example/api/oauth.access",
};

const chatProfile: OAuthProfile = {
  ...constructStandardProfile(chatEndpoints),
  pkce: false,
  lostGrantErrors: ["invalid_refresh_token"],
  constructAuthorizeParams: ({ default: scopes = [] }) => ({
    scope: scopes.join(","),
  }),
  readError: (_response, body) =>
    body.ok === false ? { code: String(body.error) } : undefined,
};

const setupChat = (options: Partial<ProfileOptions> = {}) =>
  setupProfile({
    provider: "chat",
    scopes: ["chat:write", "channels:history"],
    profile: chatProfile,
    ...options,
  });

const chatIssued = (overrides: Record<string, unknown> = {}) =>
  Response.json({
    ok: true,
    access_token: "xoxb-1",
    scope: "chat:write,channels:history",
    ...overrides,
  });

const teamEndpoints = {
  authorize: "https://team.example/oauth/authorize",
  token: "https://team.example/api/oauth.access",
};

const splitScopes = (scope: unknown) => String(scope).split(",");

const teamProfile: OAuthProfile = {
  ...chatProfile,
  endpoints: teamEndpoints,
  defaultToken: "bot",
  sharedTokens: ["bot"],
  constructAuthorizeParams: ({ bot = [], user = [] }) => ({
    scope: bot.join(","),
    user_scope: user.join(","),
  }),
  parseTokens: (body, previous) => {
    if (body.token_type === "user") {
      return { tokens: { user: parseStandardToken(body, previous?.user) } };
    }

    const user = body.authed_user as TokenResponse | undefined;
    const team = body.team as { id: string } | undefined;

    return {
      tokens: {
        bot: parseStandardToken(body, previous?.bot),
        ...(user?.access_token
          ? { user: parseStandardToken(user, previous?.user) }
          : {}),
      },
      scopes: {
        bot: splitScopes(body.scope),
        ...(user?.scope ? { user: splitScopes(user.scope) } : {}),
      },
      ...(team ? { account: { id: team.id, subject: String(user?.id) } } : {}),
    };
  },
};

const teamIssued = (overrides: Record<string, unknown> = {}) =>
  Response.json({
    ok: true,
    access_token: "xoxb-1",
    refresh_token: "xoxe-b1",
    expires_in: 3600,
    scope: "chat:write",
    team: { id: "T1" },
    authed_user: {
      id: "U1",
      access_token: "xoxp-1",
      refresh_token: "xoxe-u1",
      expires_in: 3600,
      scope: "search:read",
    },
    ...overrides,
  });

const bobIssued = () =>
  teamIssued({
    authed_user: { id: "U2", access_token: "xoxp-2", scope: "search:read" },
  });

const bob = { requester: "planner", id: "task-9", principal: "bob" };

const setupTeam = (
  options: Partial<ProfileOptions> = {},
  grants?: BoundGrants,
) =>
  setupProfile(
    {
      provider: "team",
      scopes: { bot: ["chat:write"], user: ["search:read"] },
      profile: teamProfile,
      ...options,
    },
    grants,
  );

const revokedTokens = (revokeTokens: {
  mock: { calls: Parameters<OAuthProfile["revokeTokens"]>[] };
}) => revokeTokens.mock.calls.map(([tokens]) => tokens.accessToken);

describe("oauthConnection", () => {
  const fetch = vi.fn<typeof globalThis.fetch>();

  beforeEach(() => {
    fetch.mockReset();
    fetch.mockImplementation(async (url) =>
      url === revokeUrl ? new Response(null, { status: 200 }) : issued(),
    );
    vi.stubGlobal("fetch", fetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const revocations = () =>
    fetch.mock.calls.filter(([url]) => url === revokeUrl);

  it("builds a Google authorization URL with the scopes, a state and a PKCE challenge", async () => {
    const { connection } = setup();

    const authUrl = new URL((await connection.authorize(grant)) ?? "");
    const params = Object.fromEntries(authUrl.searchParams);

    expect(authUrl.origin + authUrl.pathname).toBe(
      "https://accounts.google.com/o/oauth2/v2/auth",
    );
    expect(params).toMatchObject({
      response_type: "code",
      client_id: "client-id",
      redirect_uri: "https://executor.example/oauth/callback",
      scope: `${gmail} openid email`,
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "true",
      code_challenge_method: "S256",
    });
    expect(params.state).toMatch(/^google\.[\w-]{22}$/);
  });

  it("exchanges the callback's code with the PKCE verifier and reports the grant ready", async () => {
    const { connection, events } = setup();
    const callback = await consent(connection);

    await expect(connection.callback(callback)).resolves.toEqual(grant);

    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(tokenUrl);
    expect(formOf(init)).toMatchObject({
      grant_type: "authorization_code",
      code: "code-1",
      client_id: "client-id",
      client_secret: "client-secret",
      redirect_uri: "https://executor.example/oauth/callback",
    });
    expect(events).toEqual([ready(grant)]);
    await expect(connection.token(grant)).resolves.toBe("access-1");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("sends the verifier whose hash is the authorization URL's challenge", async () => {
    const { connection } = setup();
    const authUrl = new URL((await connection.authorize(grant)) ?? "");
    const state = authUrl.searchParams.get("state") ?? "";

    await connection.callback(
      `https://executor.example/oauth/callback?code=code-1&state=${state}`,
    );

    const verifier = formOf(fetch.mock.calls[0]![1]).code_verifier!;
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(
      authUrl.searchParams.get("code_challenge"),
    );
  });

  it("refuses a callback that answers no pending authorization", async () => {
    const { connection } = setup();

    await expect(
      connection.callback("/oauth/callback?code=code-1&state=forged"),
    ).rejects.toThrow("no pending authorization");
  });

  it("tells a human who opens a completed link again that the account is already connected", async () => {
    const { connection, events } = setup();
    const callback = await consent(connection);
    await connection.callback(callback);

    await expect(connection.callback(callback)).rejects.toThrow(
      new AlreadyConnectedError("google"),
    );
    expect(events).toEqual([ready(grant)]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("forgets a completed link once it expires, answering it as unknown", async () => {
    vi.useFakeTimers();
    const { connection } = setup();
    const callback = await consent(connection);
    await connection.callback(callback);

    vi.advanceTimersByTime(hour);

    await expect(connection.callback(callback)).rejects.toThrow(
      UnknownStateError,
    );
  });

  it("keeps a link open when its callback brings no code", async () => {
    const { connection } = setup();
    const link = await connection.authorize(grant);

    await expect(
      connection.callback(redirectOf(link, "scope=email")),
    ).rejects.toThrow("The OAuth callback has no code");
    await expect(connection.callback(redirectOf(link))).resolves.toEqual(grant);
  });

  it("refuses and forgets an authorization the human finishes after it expired", async () => {
    vi.useFakeTimers();
    const { connection, events } = setup();
    const callback = await consent(connection);

    vi.advanceTimersByTime(hour);

    await expect(connection.callback(callback)).rejects.toThrow("expired");
    await expect(connection.callback(callback)).rejects.toThrow(
      UnknownStateError,
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it("reports a proposal denied when the human denies access", async () => {
    const { connection, events } = setup();
    const callback = await consent(connection, "error=access_denied");

    await expect(connection.callback(callback)).rejects.toThrow(
      "The human denied access (access_denied)",
    );
    expect(events).toEqual([
      {
        type: "denied",
        provider: "google",
        grant,
        reason: "The human denied access (access_denied)",
      },
    ]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("denies no proposal at a link the human already completed", async () => {
    const { connection, events } = setup();
    const link = await connection.authorize(grant);
    await connection.callback(redirectOf(link));

    await expect(
      connection.callback(redirectOf(link, "error=access_denied")),
    ).rejects.toThrow("The human denied access (access_denied)");
    expect(events).toEqual([ready(grant)]);
    await expect(connection.token(grant)).resolves.toBe("access-1");
  });

  it("connects no proposal at a link the human denied", async () => {
    const { connection, events } = setup();
    const link = await connection.authorize(grant);
    await connection
      .callback(redirectOf(link, "error=access_denied"))
      .catch(() => {});

    await expect(connection.callback(redirectOf(link))).rejects.toThrow(
      "No task waits on this authorization any more",
    );
    expect(events.map(({ type }) => type)).toEqual(["denied"]);
  });

  it("revokes a first grant missing some of the scopes, asking the human to consent again at a new link", async () => {
    const { connection, events } = setup({
      scopes: [gmail, calendar],
      revokeOnEnd: true,
    });
    const first = await connection.authorize(grant);

    await expect(connection.callback(redirectOf(first))).rejects.toThrow(
      "The human didn't grant every scope, so they must consent again at a new link",
    );

    const [required] = events;
    expect(formOf(revocations()[0]?.[1])).toEqual({ token: "refresh-1" });
    expect(events).toEqual([
      {
        type: "required",
        provider: "google",
        grant,
        url: expect.any(String),
        reason: "Grant every permission the link asks for",
      },
    ]);
    await expect(connection.listGrants()).resolves.toEqual([]);

    const url = required?.type === "required" ? required.url : undefined;
    fetch.mockImplementation(async () =>
      issued({ scope: `${gmail} ${calendar}` }),
    );
    await connection.callback(redirectOf(url));

    expect(url).not.toBe(first);
    expect(new URL(url ?? "").searchParams.get("scope")).toBe(
      `${gmail} ${calendar} openid email`,
    );
    expect(events.at(-1)).toEqual(ready(grant));
    await expect(connection.authorize(second)).resolves.toBeUndefined();
  });

  it("still denies a proposal whose human denies consent at the new link", async () => {
    const { connection, events } = setup({ scopes: [gmail, calendar] });
    await connection.callback(await consent(connection)).catch(() => {});
    const [required] = events;
    const url = required?.type === "required" ? required.url : undefined;

    await expect(
      connection.callback(redirectOf(url, "error=access_denied")),
    ).rejects.toThrow("denied");

    expect(events.map(({ type }) => type)).toEqual(["required", "denied"]);
  });

  describe("a principal's shared grant", () => {
    it("lets a later proposal reuse an approved grant without asking the human again", async () => {
      const { connection } = setup();
      await connect(connection);

      await expect(connection.authorize(second)).resolves.toBeUndefined();

      await expect(connection.token(second)).resolves.toBe("access-1");
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("adds every concurrent reuse to the grant", async () => {
      const { connection } = setup();
      await connect(connection);
      const third = { requester: "planner", id: "task-3", principal };

      await Promise.all([
        connection.authorize(second),
        connection.authorize(third),
      ]);

      await expect(connection.token(second)).resolves.toBe("access-1");
      await expect(connection.token(third)).resolves.toBe("access-1");
    });

    it("asks for consent again when the grant lacks a scope, requesting the scopes it already has too", async () => {
      const grants = grantsOf();
      const { connection: inbox } = setup({}, grants);
      const { connection: planner } = setup({ scopes: [calendar] }, grants);
      await connect(inbox);
      fetch.mockImplementation(async () =>
        issued({ access_token: "access-2", scope: `${gmail} ${calendar}` }),
      );

      const authUrl = await planner.authorize(second);

      expect(new URL(authUrl ?? "").searchParams.get("scope")).toBe(
        `${gmail} ${calendar} openid email`,
      );
      await planner.callback(redirectOf(authUrl));
      await expect(inbox.token(grant)).resolves.toBe("access-2");
      await expect(planner.token(second)).resolves.toBe("access-2");
      await expect(inbox.authorize(second)).resolves.toBeUndefined();
      expect(revocations()).toEqual([]);
    });

    it("keeps the grant when the human denies or narrows a wider consent, holding back only the new proposal", async () => {
      const grants = grantsOf();
      const { connection: inbox } = setup({}, grants);
      const { connection: planner, events } = setup(
        { scopes: [calendar] },
        grants,
      );
      await connect(inbox);

      await expect(
        planner.callback(
          redirectOf(await planner.authorize(second), "error=access_denied"),
        ),
      ).rejects.toThrow("denied");
      fetch.mockImplementation(async () =>
        issued({ access_token: "access-2" }),
      );
      await expect(
        planner.callback(redirectOf(await planner.authorize(second))),
      ).rejects.toThrow("didn't grant every scope");

      expect(events).toEqual([
        expect.objectContaining({ type: "denied", grant: second }),
        expect.objectContaining({ type: "required", grant: second }),
      ]);
      expect(revocations()).toEqual([]);
      await expect(inbox.token(grant)).resolves.toBe("access-2");
      await expect(planner.token(second)).rejects.toBeInstanceOf(
        ConnectionRevokedError,
      );
    });

    it("lets another requester delegating for the same principal reuse the grant", async () => {
      const { connection } = setup();
      const delegated = { requester: "concierge", id: "task-1", principal };
      await connect(connection);

      await expect(connection.authorize(delegated)).resolves.toBeUndefined();
      await expect(connection.token(delegated)).resolves.toBe("access-1");
    });

    it("keeps each principal's grant apart", async () => {
      const { connection } = setup();
      const other = { requester: "planner", id: "task-9", principal: "bob" };
      await connect(connection);

      await expect(connection.authorize(other)).resolves.toMatch(
        /^https:\/\/accounts\.google\.com\//,
      );
      await expect(connection.token(other)).rejects.toThrow(
        "isn't connected for this task",
      );
    });

    it("refuses a token to a proposal that doesn't use the grant", async () => {
      const { connection } = setup();
      await connect(connection);

      await expect(connection.token(second)).rejects.toBeInstanceOf(
        ConnectionRevokedError,
      );
    });

    it("revokes the grant with the provider once its last proposal releases it, with revokeOnEnd", async () => {
      const { connection, events } = setup({ revokeOnEnd: true });
      await connect(connection);
      await connection.authorize(second);

      await connection.release(grant);

      expect(revocations()).toEqual([]);
      await expect(connection.token(second)).resolves.toBe("access-1");
      await expect(connection.token(grant)).rejects.toBeInstanceOf(
        ConnectionRevokedError,
      );

      await connection.release(second);
      await connection.release(second);

      expect(revocations()).toHaveLength(1);
      expect(formOf(revocations()[0]![1])).toEqual({ token: "refresh-1" });
      await expect(connection.listGrants()).resolves.toEqual([]);
      expect(events.map(({ type }) => type)).toEqual(["ready"]);
    });

    it("keeps a released grant for later proposals by default", async () => {
      const { connection } = setup();
      await connect(connection);

      await connection.release(grant);

      expect(revocations()).toEqual([]);
      await expect(connection.token(grant)).rejects.toBeInstanceOf(
        ConnectionRevokedError,
      );
      await expect(connection.authorize(second)).resolves.toBeUndefined();
      await expect(connection.token(second)).resolves.toBe("access-1");
    });

    it("revokes the principal's grant for every proposal at once when the executor removes it", async () => {
      const { connection, events } = setup();
      await connect(connection);
      await connection.authorize(second);
      await connection.authorize({
        requester: "concierge",
        id: "t",
        principal,
      });

      await connection.revoke(principal);

      expect(revocations()).toHaveLength(1);
      await expect(connection.listGrants()).resolves.toEqual([]);
      expect(events.at(-1)).toEqual({
        type: "revoked",
        provider: "google",
        principal,
        requesters: ["planner", "concierge"],
        holders: [
          { requester: "planner", id: "task-1" },
          { requester: "planner", id: "task-2" },
          { requester: "concierge", id: "t" },
        ],
        account: alice,
        reason: "The executor removed the connection",
      });
      await expect(connection.token(grant)).rejects.toThrow("isn't connected");
      await expect(connection.token(second)).rejects.toThrow("isn't connected");
    });
  });

  describe("a principal's pending link", () => {
    const third = { requester: "concierge", id: "task-3", principal };

    it("gives concurrent proposals one link, and readies them all once the human connects", async () => {
      const { connection, events } = setup();

      const [link, again] = await Promise.all([
        connection.authorize(grant),
        connection.authorize(second),
      ]);
      await connection.callback(redirectOf(link));

      expect(again).toBe(link);
      expect(events).toEqual([ready(grant), ready(second)]);
      await expect(connection.token(second)).resolves.toBe("access-1");
    });

    it("mints one wider link for scopes the pending one lacks, which readies every proposal waiting on it", async () => {
      const grants = grantsOf();
      const { connection: inbox } = setup({}, grants);
      const { connection: planner, events } = setup(
        { scopes: [calendar] },
        grants,
      );
      fetch.mockImplementation(async () =>
        issued({ scope: `${gmail} ${calendar}` }),
      );

      const narrow = await inbox.authorize(grant);
      const wide = await planner.authorize(second);
      await planner.callback(redirectOf(wide));

      expect(wide).not.toBe(narrow);
      expect(new URL(wide ?? "").searchParams.get("scope")).toBe(
        `${gmail} ${calendar} openid email`,
      );
      expect(events).toEqual([ready(grant), ready(second)]);
      await expect(inbox.token(grant)).resolves.toBe("access-1");
      await expect(planner.token(second)).resolves.toBe("access-1");
    });

    it("readies only the proposals an earlier, narrower link covers, leaving the rest on the wider one", async () => {
      const grants = grantsOf();
      const { connection: inbox, events } = setup({}, grants);
      const { connection: planner } = setup({ scopes: [calendar] }, grants);

      const narrow = await inbox.authorize(grant);
      const wide = await planner.authorize(second);
      await inbox.callback(redirectOf(narrow));

      expect(events).toEqual([ready(grant)]);
      await expect(planner.authorize(third)).resolves.toBe(wide);
      await expect(planner.token(second)).rejects.toBeInstanceOf(
        ConnectionRevokedError,
      );
    });

    it("denies every proposal waiting on a link the human denies", async () => {
      const { connection, events } = setup();
      const link = await connection.authorize(grant);
      await connection.authorize(second);

      await expect(
        connection.callback(redirectOf(link, "error=access_denied")),
      ).rejects.toThrow("denied");

      expect(events).toEqual([
        expect.objectContaining({ type: "denied", grant }),
        expect.objectContaining({ type: "denied", grant: second }),
      ]);
    });

    it("links a connected task to a fresh consent for access it still lacks, readying it again once the human consents", async () => {
      const { connection, events } = setup();
      await connect(connection);

      const access = await connection.constructAccessUrl(grant);
      await connection.callback(redirectOf(access, "code=code-2"));

      expect(new URL(access).searchParams.get("scope")).toBe(
        `${gmail} openid email`,
      );
      expect(events).toEqual([ready(grant), ready(grant)]);
    });

    it("links a task to the access URL its connection was given", async () => {
      const accessUrl = "https://admin.example/apps/inbox";
      const { connection } = setup({ accessUrl });
      await connect(connection);

      await expect(connection.constructAccessUrl(grant)).resolves.toBe(
        accessUrl,
      );
    });

    it("mints a new link once the pending one expired, carrying over the proposals it held", async () => {
      vi.useFakeTimers();
      const { connection, events } = setup();
      const expired = await connection.authorize(grant);

      vi.advanceTimersByTime(hour);
      const link = await connection.authorize(second);
      await connection.callback(redirectOf(link));

      expect(link).not.toBe(expired);
      expect(events).toEqual([ready(grant), ready(second)]);
    });
  });

  it("refreshes an expiring token once for concurrent callers, keeping the refresh token", async () => {
    vi.useFakeTimers();
    const { connection } = setup();
    await connect(connection);
    await connection.authorize(second);
    fetch.mockResolvedValue(
      Response.json({ access_token: "access-2", expires_in: 3600 }),
    );

    vi.advanceTimersByTime(hour);
    const tokens = await Promise.all([
      connection.token(grant),
      connection.token(second),
    ]);

    expect(tokens).toEqual(["access-2", "access-2"]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(formOf(fetch.mock.calls[1]![1])).toEqual({
      client_id: "client-id",
      client_secret: "client-secret",
      grant_type: "refresh_token",
      refresh_token: "refresh-1",
    });

    vi.advanceTimersByTime(hour);
    fetch.mockResolvedValue(Response.json({ access_token: "access-3" }));
    await expect(connection.token(grant)).resolves.toBe("access-3");
    expect(formOf(fetch.mock.calls[2]![1]).refresh_token).toBe("refresh-1");
  });

  it("asks the human to connect again once the provider refuses its refresh token", async () => {
    vi.useFakeTimers();
    const { connection, grants, events } = setup();
    await connect(connection);
    fetch.mockResolvedValue(
      Response.json({ error: "invalid_grant" }, { status: 400 }),
    );

    vi.advanceTimersByTime(hour);

    await expect(connection.token(grant)).rejects.toBeInstanceOf(
      AccessRequiredError,
    );
    expect(grants.lost).toEqual([
      expect.objectContaining({
        principal,
        holders: [{ requester: "planner", id: "task-1" }],
      }),
    ]);
    expect(events.map(({ type }) => type)).toEqual(["ready"]);
    await expect(connection.token(grant)).rejects.toBeInstanceOf(
      AccessRequiredError,
    );
  });

  it("keeps a grant through a refresh the provider keeps failing to answer", async () => {
    vi.useFakeTimers();
    const { connection, events } = setup();
    await connect(connection);
    fetch.mockImplementation(async () =>
      Response.json(
        { error: "temporarily_unavailable", error_description: "Try later" },
        { status: 503 },
      ),
    );

    vi.advanceTimersByTime(hour);

    await Promise.all([
      expect(connection.token(grant)).rejects.toThrow("Try later"),
      vi.runAllTimersAsync(),
    ]);

    expect(fetch).toHaveBeenCalledTimes(5);
    expect(events.map(({ type }) => type)).toEqual(["ready"]);
  });

  it("retries a refresh the provider failed to answer, such as with a 503 page or a dropped connection", async () => {
    vi.useFakeTimers();
    const { connection } = setup();
    await connect(connection);

    fetch
      .mockResolvedValueOnce(new Response("<html>Busy</html>", { status: 503 }))
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(
        Response.json({ access_token: "access-2", expires_in: 3600 }),
      );

    vi.advanceTimersByTime(hour);
    const token = connection.token(grant);
    await vi.runAllTimersAsync();

    await expect(token).resolves.toBe("access-2");
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("doesn't retry a refresh the provider refused", async () => {
    vi.useFakeTimers();
    const { connection } = setup();
    await connect(connection);
    fetch.mockResolvedValue(
      Response.json({ error: "invalid_client" }, { status: 401 }),
    );

    vi.advanceTimersByTime(hour);

    await expect(connection.token(grant)).rejects.toThrow("invalid_client");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("runs a provider from its endpoints, and needs either endpoints or a profile", async () => {
    const dropbox = {
      provider: "dropbox",
      scopes: ["files.content.read"],
      ...client,
    };
    const endpoints = {
      authorize: "https://www.dropbox.com/oauth2/authorize",
      token: "https://api.dropboxapi.com/oauth2/token",
    };

    // @ts-expect-error A provider needs its endpoints or a profile.
    expect(() => oauthConnection(dropbox)).toThrow(
      "oauthConnection() takes either endpoints or a profile",
    );
    expect(() =>
      // @ts-expect-error A provider takes its endpoints or a profile, not both.
      oauthConnection({ ...dropbox, endpoints, profile: chatProfile }),
    ).toThrow("oauthConnection() takes either endpoints or a profile");

    const connection = grantsOf().bind(
      oauthConnection({ ...dropbox, endpoints }),
    );
    fetch.mockResolvedValue(Response.json({ access_token: "sl.1" }));

    const authUrl = await connection.authorize(grant);
    const { origin, pathname, searchParams } = new URL(authUrl ?? "");
    expect(origin + pathname).toBe("https://www.dropbox.com/oauth2/authorize");
    expect(searchParams.has("access_type")).toBe(false);

    await connection.callback(redirectOf(authUrl));
    await connection.release(grant);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("stops calling a listener once it unsubscribes", async () => {
    const { connection } = setup();
    const listener = vi.fn<(event: ConnectionEvent) => void>();
    const stop = connection.watch(listener);

    stop();
    await connect(connection);

    expect(listener).not.toHaveBeenCalled();
  });

  describe("github", () => {
    beforeEach(() => {
      fetch.mockImplementation(async (url) =>
        url === githubRevoke
          ? new Response(null, { status: 204 })
          : githubIssued(),
      );
    });

    it("knows GitHub's authorization endpoint without being passed endpoints", async () => {
      const { connection } = setupGithub();

      const authUrl = new URL((await connection.authorize(grant)) ?? "");

      expect(authUrl.origin + authUrl.pathname).toBe(
        "https://github.com/login/oauth/authorize",
      );
      expect(authUrl.searchParams.get("scope")).toBe("repo");
      expect(authUrl.searchParams.has("access_type")).toBe(false);
    });

    it("asks GitHub for a JSON token response and connects comma-separated scopes", async () => {
      const { connection, events } = setupGithub({
        scopes: ["repo", "read:org"],
      });
      fetch.mockResolvedValue(githubIssued({ scope: "repo,read:org" }));

      await expect(connect(connection)).resolves.toEqual(grant);

      const [url, init] = fetch.mock.calls[0]!;
      expect(url).toBe(githubToken);
      expect(new Headers(init?.headers).get("accept")).toBe("application/json");
      expect(events).toEqual([{ type: "ready", provider: "github", grant }]);
      await expect(connection.token(grant)).resolves.toBe("gho_1");
    });

    it("connects when GitHub drops a requested scope that another granted scope implies", async () => {
      const { connection } = setupGithub({ scopes: ["user", "user:email"] });
      fetch.mockResolvedValue(githubIssued({ scope: "user" }));

      await expect(connect(connection)).resolves.toEqual(grant);
      await expect(connection.authorize(second)).resolves.toBeUndefined();
    });

    it("still refuses a grant missing a scope that no granted scope implies", async () => {
      const { connection } = setupGithub({ scopes: ["repo", "gist"] });
      fetch.mockResolvedValue(githubIssued({ scope: "repo" }));

      await expect(connect(connection)).rejects.toThrow(
        "The human didn't grant every scope",
      );
    });

    it("reports GitHub's own error when it refuses a code with a successful status", async () => {
      const { connection } = setupGithub();
      fetch.mockResolvedValue(
        Response.json({
          error: "bad_verification_code",
          error_description: "The code passed is incorrect or expired.",
        }),
      );

      await expect(connect(connection)).rejects.toThrow(
        "The provider refused the token request: The code passed is incorrect or expired.",
      );
    });

    it("asks the human to connect again once GitHub refuses its refresh token", async () => {
      vi.useFakeTimers();
      const { connection, grants } = setupGithub();
      fetch.mockResolvedValue(
        githubIssued({ refresh_token: "ghr_1", expires_in: 28_800 }),
      );
      await connect(connection);
      fetch.mockResolvedValue(Response.json({ error: "bad_refresh_token" }));

      vi.advanceTimersByTime(8 * hour);

      await expect(connection.token(grant)).rejects.toBeInstanceOf(
        AccessRequiredError,
      );
      expect(grants.lost).toEqual([expect.objectContaining({ principal })]);
    });

    it("revokes the grant through GitHub's API with the client's credentials", async () => {
      const { connection } = setupGithub({ revokeOnEnd: true });
      await connect(connection);

      await connection.release(grant);

      const [url, init] = fetch.mock.calls.at(-1)!;
      const headers = new Headers(init?.headers);
      expect(url).toBe(githubRevoke);
      expect(init?.method).toBe("DELETE");
      expect(headers.get("authorization")).toBe(
        `Basic ${Buffer.from("client-id:client-secret").toString("base64")}`,
      );
      expect(headers.get("accept")).toBe("application/vnd.github+json");
      expect(JSON.parse(bodyText(init))).toEqual({ access_token: "gho_1" });
      await expect(connection.listGrants()).resolves.toEqual([]);
    });

    it("refuses a revocation GitHub doesn't accept", async () => {
      fetch.mockResolvedValue(new Response(null, { status: 422 }));

      await expect(
        githubProfile.revokeTokens({ accessToken: "gho_1" }, client),
      ).rejects.toThrow(
        "The provider refused to revoke the github grant (status 422)",
      );
    });

    it("links a task to the OAuth app's settings for the access it lacks", async () => {
      const { connection } = setupGithub();

      await expect(connection.constructAccessUrl(grant)).resolves.toBe(
        "https://github.com/settings/connections/applications/client-id",
      );
    });

    it("connects a GitHub App, which reports no scopes, when the skill asks for none", async () => {
      const { connection } = setupGithub({ scopes: [] });
      fetch.mockResolvedValue(githubIssued({ scope: "" }));

      await expect(connect(connection)).resolves.toEqual(grant);
      await expect(connection.token(grant)).resolves.toBe("gho_1");
    });
  });

  describe("github-app", () => {
    beforeEach(() => {
      fetch.mockImplementation(async (url) =>
        url === githubRevoke
          ? new Response(null, { status: 204 })
          : githubIssued({ scope: "" }),
      );
    });

    it("links to the app's installation page without a PKCE challenge", async () => {
      const { connection } = setupGithubApp();

      const authUrl = new URL((await connection.authorize(grant)) ?? "");

      expect(authUrl.origin + authUrl.pathname).toBe(
        "https://github.com/apps/triager/installations/new",
      );
      expect(authUrl.searchParams.get("state")).toBeTruthy();
      expect(authUrl.searchParams.has("code_challenge")).toBe(false);
    });

    it("connects from the installation's callback without a PKCE verifier", async () => {
      const { connection, events } = setupGithubApp();

      await expect(
        connection.callback(
          await consent(
            connection,
            "code=code-1&installation_id=7&setup_action=install",
          ),
        ),
      ).resolves.toEqual(grant);

      const [url, init] = fetch.mock.calls[0]!;
      expect(url).toBe(githubToken);
      expect(formOf(init)).not.toHaveProperty("code_verifier");
      expect(events).toEqual([
        { type: "ready", provider: "github-app", grant },
      ]);
      await expect(connection.token(grant)).resolves.toBe("gho_1");
    });

    it("links a task to the app's installation page to pick the repositories it lacks", async () => {
      const { connection } = setupGithubApp();

      await expect(connection.constructAccessUrl(grant)).resolves.toBe(
        "https://github.com/apps/triager/installations/new",
      );
    });

    it("refreshes and revokes through GitHub like an OAuth app", async () => {
      vi.useFakeTimers();
      const { connection } = setupGithubApp({ revokeOnEnd: true });
      fetch.mockResolvedValue(
        githubIssued({ scope: "", refresh_token: "ghr_1", expires_in: 28_800 }),
      );
      await connect(connection);
      fetch.mockResolvedValue(
        githubIssued({ access_token: "gho_2", scope: "" }),
      );

      vi.advanceTimersByTime(8 * hour);

      await expect(connection.token(grant)).resolves.toBe("gho_2");
      expect(formOf(fetch.mock.calls.at(-1)![1])).toMatchObject({
        grant_type: "refresh_token",
        refresh_token: "ghr_1",
      });

      fetch.mockResolvedValue(new Response(null, { status: 204 }));
      await connection.release(grant);

      expect(fetch.mock.calls.at(-1)![0]).toBe(githubRevoke);
      await expect(connection.listGrants()).resolves.toEqual([]);
    });

    it("needs the app's slug, and takes no scopes, which the app's permissions decide", () => {
      const options = { ...client };

      const scoped = () =>
        githubAppConnection({
          slug: "triager",
          // @ts-expect-error A GitHub App grants access through its permissions, not scopes.
          scopes: ["repo"],
          ...options,
        });

      // @ts-expect-error A GitHub App connection needs the app's slug.
      expectTypeOf(githubAppConnection).toBeCallableWith(options);
      expectTypeOf(scoped).toBeFunction();
    });
  });

  describe("a custom profile", () => {
    beforeEach(() => {
      fetch.mockImplementation(async () => chatIssued());
    });

    it("builds the authorization URL from the profile's params, without PKCE when it's off", async () => {
      const { connection } = setupChat();

      const authUrl = new URL((await connection.authorize(grant)) ?? "");
      await connection.callback(redirectOf(authUrl.toString()));

      expect(authUrl.origin + authUrl.pathname).toBe(chatEndpoints.authorize);
      expect(authUrl.searchParams.get("scope")).toBe(
        "chat:write,channels:history",
      );
      expect(authUrl.searchParams.has("code_challenge")).toBe(false);
      expect(formOf(fetch.mock.calls[0]![1])).not.toHaveProperty(
        "code_verifier",
      );
      await expect(connection.token(grant)).resolves.toBe("xoxb-1");
    });

    it("refuses a code the profile reads as refused, despite a successful status", async () => {
      const { connection, events } = setupChat();
      fetch.mockResolvedValue(
        Response.json({ ok: false, error: "invalid_code" }),
      );
      const link = await connection.authorize(grant);

      await expect(connection.callback(redirectOf(link))).rejects.toThrow(
        "The provider refused the token request: invalid_code",
      );
      await expect(connection.authorize(grant)).resolves.toBe(link);
      expect(events).toEqual([]);
    });

    it("asks the human to connect again on one of the profile's lost-grant errors", async () => {
      vi.useFakeTimers();
      const { connection, grants } = setupChat();
      fetch.mockResolvedValue(
        chatIssued({ refresh_token: "xoxe-1", expires_in: 3600 }),
      );
      await connect(connection);
      fetch.mockResolvedValue(
        Response.json({ ok: false, error: "invalid_refresh_token" }),
      );

      vi.advanceTimersByTime(hour);

      await expect(connection.token(grant)).rejects.toBeInstanceOf(
        AccessRequiredError,
      );
      expect(grants.lost).toEqual([expect.objectContaining({ principal })]);
    });

    it("revokes through the profile with the client's credentials", async () => {
      const revokeTokens = vi.fn<OAuthProfile["revokeTokens"]>();
      const { connection } = setupChat({
        profile: { ...chatProfile, revokeTokens },
      });
      await connect(connection);

      await connection.revoke(principal);

      expect(revokeTokens).toHaveBeenCalledWith(
        { accessToken: "xoxb-1" },
        { clientId: "client-id", clientSecret: "client-secret" },
      );
    });
  });

  describe("a profile with several tokens", () => {
    beforeEach(() => {
      fetch.mockImplementation(async () => teamIssued());
    });

    it("requests each token's scopes, and connects every token with its account", async () => {
      const { connection } = setupTeam();

      const authUrl = new URL((await connection.authorize(grant)) ?? "");
      await connection.callback(redirectOf(authUrl.toString()));

      expect(authUrl.searchParams.get("scope")).toBe("chat:write");
      expect(authUrl.searchParams.get("user_scope")).toBe("search:read");
      await expect(connection.token(grant)).resolves.toBe("xoxb-1");
      await expect(connection.token(grant, "user")).resolves.toBe("xoxp-1");
      await expect(connection.account(grant)).resolves.toEqual({
        id: "T1",
        subject: "U1",
      });
    });

    it("grants scopes passed as a list to the profile's default token", () => {
      expect(setupTeam({ scopes: ["chat:write"] }).connection.scopes).toEqual({
        bot: ["chat:write"],
      });
      expect(setup().connection.scopes).toEqual({ default: [gmail] });
    });

    it("refreshes each token on its own, keeping the others", async () => {
      vi.useFakeTimers();
      const { connection } = setupTeam();
      await connect(connection);
      fetch.mockResolvedValue(
        Response.json({
          ok: true,
          token_type: "user",
          access_token: "xoxp-9",
          expires_in: 3600,
        }),
      );

      vi.advanceTimersByTime(hour);

      await expect(connection.token(grant, "user")).resolves.toBe("xoxp-9");
      expect(formOf(fetch.mock.calls[1]![1]).refresh_token).toBe("xoxe-u1");
      fetch.mockResolvedValue(
        teamIssued({ access_token: "xoxb-9", authed_user: undefined }),
      );
      await expect(connection.token(grant)).resolves.toBe("xoxb-9");
      expect(formOf(fetch.mock.calls[2]![1]).refresh_token).toBe("xoxe-b1");
      await expect(connection.token(grant, "user")).resolves.toBe("xoxp-9");
    });

    it("refuses a token the grant doesn't hold, or a refresh that doesn't renew it", async () => {
      vi.useFakeTimers();
      const { connection } = setupTeam();
      await connect(connection);
      fetch.mockResolvedValue(
        Response.json({ ok: true, token_type: "user", access_token: "xoxp-9" }),
      );

      vi.advanceTimersByTime(hour);

      await expect(connection.token(grant, "admin")).rejects.toThrow(
        'The team grant has no token named "admin"',
      );
      await expect(connection.token(grant)).rejects.toThrow(
        'The provider\'s refresh response has no token named "bot"',
      );
    });

    it("keeps a token that a wider consent for the same account leaves out", async () => {
      const grants = grantsOf();
      const { connection: inbox } = setupTeam({}, grants);
      const { connection: wider } = setupTeam(
        { scopes: { bot: ["chat:write", "channels:history"] } },
        grants,
      );
      await connect(inbox);
      fetch.mockResolvedValue(
        teamIssued({
          access_token: "xoxb-2",
          scope: "chat:write,channels:history",
          authed_user: { id: "U1" },
        }),
      );

      await wider.callback(redirectOf(await wider.authorize(second)));

      await expect(inbox.token(grant)).resolves.toBe("xoxb-2");
      await expect(inbox.token(grant, "user")).resolves.toBe("xoxp-1");
      await expect(inbox.authorize(second)).resolves.toBeUndefined();
    });

    it("drops the earlier account's tokens when the human connects another account", async () => {
      const grants = grantsOf();
      const { connection: inbox } = setupTeam({}, grants);
      const { connection: wider } = setupTeam(
        { scopes: { bot: ["chat:write", "channels:history"] } },
        grants,
      );
      await connect(inbox);
      fetch.mockResolvedValue(
        teamIssued({
          access_token: "xoxb-2",
          scope: "chat:write,channels:history",
          team: { id: "T2" },
          authed_user: { id: "U1" },
        }),
      );

      await wider.callback(redirectOf(await wider.authorize(second)));
      await inbox.revokeAccount({ id: "T1", reason: "Uninstalled" });

      await expect(wider.token(second)).resolves.toBe("xoxb-2");
      await expect(wider.token(second, "user")).rejects.toThrow(
        'no token named "user"',
      );
      await expect(wider.account(second)).resolves.toMatchObject({ id: "T2" });
      await expect(wider.accounts(second)).resolves.toEqual([
        expect.objectContaining({
          account: expect.objectContaining({ id: "T2" }),
        }),
      ]);
    });

    it("revokes an account's shared token only once its last human's grant ends", async () => {
      const revokeTokens = vi.fn<OAuthProfile["revokeTokens"]>();
      const { connection } = setupTeam({
        revokeOnEnd: true,
        profile: { ...teamProfile, revokeTokens },
      });
      await connect(connection);
      fetch.mockResolvedValue(bobIssued());
      await connect(connection, bob);

      await connection.release(grant);

      expect(revokedTokens(revokeTokens)).toEqual(["xoxp-1"]);

      await connection.release(bob);

      expect(revokedTokens(revokeTokens)).toEqual([
        "xoxp-1",
        "xoxb-1",
        "xoxp-2",
      ]);
      await expect(connection.listGrants()).resolves.toEqual([]);
    });

    it("revokes only the tokens no other human shares when it refuses a partial consent", async () => {
      const revokeTokens = vi.fn<OAuthProfile["revokeTokens"]>();
      const { connection } = setupTeam({
        revokeOnEnd: true,
        profile: { ...teamProfile, revokeTokens },
      });
      fetch.mockResolvedValue(bobIssued());
      await connect(connection, bob);
      fetch.mockResolvedValue(
        teamIssued({
          authed_user: {
            id: "U1",
            access_token: "xoxp-1",
            scope: "users:read",
          },
        }),
      );

      await expect(connect(connection)).rejects.toThrow(
        "The human didn't grant every scope",
      );

      expect(revokedTokens(revokeTokens)).toEqual(["xoxp-1"]);
    });

    it("ends the grants of an account, or of one person in it, without calling the provider", async () => {
      const { connection, events } = setupTeam();
      await connect(connection);
      fetch.mockResolvedValue(bobIssued());
      await connect(connection, bob);

      await connection.revokeAccount({
        id: "T1",
        subject: "U2",
        reason: "Bob's tokens were revoked",
      });

      await expect(connection.token(bob)).rejects.toBeInstanceOf(
        ConnectionRevokedError,
      );
      await expect(connection.token(grant)).resolves.toBe("xoxb-1");

      await connection.revokeAccount({ id: "T1", reason: "Uninstalled" });
      await connection.revokeAccount({ id: "T9", reason: "Unknown" });

      expect(events.filter(({ type }) => type === "revoked")).toEqual([
        {
          type: "revoked",
          provider: "team",
          principal: "bob",
          requesters: ["planner"],
          holders: [{ requester: "planner", id: "task-9" }],
          account: { id: "T1", subject: "U2" },
          reason: "Bob's tokens were revoked",
        },
        {
          type: "revoked",
          provider: "team",
          principal,
          requesters: ["planner"],
          holders: [{ requester: "planner", id: "task-1" }],
          account: { id: "T1", subject: "U1" },
          reason: "Uninstalled",
        },
      ]);
      await expect(connection.listGrants()).resolves.toEqual([]);
      expect(fetch).toHaveBeenCalledTimes(2);
    });
  });

  describe("the Google profile", () => {
    it("names the account the ID token names", async () => {
      const { connection } = setup();
      await connect(connection);

      await expect(connection.account(grant)).resolves.toEqual({
        id: "1234",
        name: principal,
      });
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("asks Google's userinfo endpoint for the account when the response has no ID token", async () => {
      fetch.mockImplementation(async (url) =>
        url === userinfoUrl
          ? Response.json({ sub: "5678", email: "ada@example.com" })
          : issued({ id_token: undefined }),
      );
      const { connection } = setup();
      await connect(connection);

      const [url, init] = fetch.mock.calls[1]!;
      await expect(connection.account(grant)).resolves.toEqual({
        id: "5678",
        name: "ada@example.com",
      });
      expect(url).toBe(userinfoUrl);
      expect(new Headers(init?.headers).get("authorization")).toBe(
        "Bearer access-1",
      );
    });

    it("refuses the consent when Google won't name the account", async () => {
      fetch.mockImplementation(async (url) =>
        url === userinfoUrl
          ? new Response(null, { status: 401 })
          : issued({ id_token: undefined }),
      );
      const { connection, events } = setup();
      const link = await connection.authorize(grant);

      await expect(connection.callback(redirectOf(link))).rejects.toThrow(
        "Google refused to name the connected account (status 401)",
      );
      await expect(connection.authorize(grant)).resolves.toBe(link);
      expect(events).toEqual([]);
    });
  });

  describe("custom profiles", () => {
    it("complete the account the token response names with the provider's", async () => {
      fetch.mockResolvedValue(chatIssued({ team: { id: "T1" } }));
      const fetchAccount = vi.fn<NonNullable<OAuthProfile["fetchAccount"]>>(
        async (_tokens, named) => ({ id: named?.id ?? "", subject: "U1" }),
      );
      const { connection } = setupChat({
        profile: {
          ...chatProfile,
          parseTokens: (body) => ({
            tokens: { default: parseStandardToken(body) },
            account: { id: "T1" },
          }),
          fetchAccount,
        },
      });

      await connect(connection);

      await expect(connection.account(grant)).resolves.toEqual({
        id: "T1",
        subject: "U1",
      });
      expect(fetchAccount).toHaveBeenCalledWith(
        { accessToken: "xoxb-1" },
        { id: "T1" },
      );
    });
  });

  describe("the standard profile", () => {
    it("knows no account, and refuses one to a task that isn't connected", async () => {
      fetch.mockResolvedValue(chatIssued());
      const { connection } = setupChat();
      await connect(connection);

      await expect(connection.account(grant)).resolves.toBeUndefined();
      await expect(connection.account(second)).rejects.toBeInstanceOf(
        ConnectionRevokedError,
      );
    });

    it("refuses a revocation the provider doesn't accept", async () => {
      const profile = constructStandardProfile({
        authorize: "https://accounts.example/authorize",
        token: "https://accounts.example/token",
        revoke: revokeUrl,
      });
      fetch.mockResolvedValue(new Response(null, { status: 400 }));

      await expect(
        profile.revokeTokens({ accessToken: "access-1" }, client),
      ).rejects.toThrow(
        "The provider refused to revoke the grant (status 400)",
      );
    });

    it("names the status of a refusal without an error code", async () => {
      const { connection } = setup();
      fetch.mockResolvedValue(Response.json({}, { status: 500 }));

      await expect(connect(connection)).rejects.toThrow(
        "The provider refused the token request: status 500",
      );
    });

    it("refuses a token response without an access token", async () => {
      const { connection } = setup();
      fetch.mockResolvedValue(Response.json({ token_type: "bearer" }));

      await expect(connect(connection)).rejects.toThrow(
        "The provider's token response has no access_token",
      );
    });
  });
});

describe("Readiness", () => {
  it("waits until every expected provider is ready", async () => {
    const readiness = new Readiness();
    readiness.expect(grant, ["google", "github"]);
    const settled = vi.fn<() => void>();

    const waiting = readiness
      .wait(grant, new AbortController().signal)
      .then(settled);
    readiness.settle("google", grant);
    readiness.settle("google", second);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();

    readiness.settle("github", grant);
    await waiting;
    expect(settled).toHaveBeenCalled();
  });

  it("stops waiting once the signal aborts", async () => {
    const readiness = new Readiness();
    const controller = new AbortController();
    readiness.expect(grant, ["google"]);

    const waiting = readiness.wait(grant, controller.signal);
    controller.abort(new Error("Canceled"));

    await expect(waiting).rejects.toThrow("Canceled");
  });

  it("doesn't wait for grants it wasn't told to expect", async () => {
    const readiness = new Readiness();
    readiness.expect(grant, []);

    await expect(
      readiness.wait(grant, new AbortController().signal),
    ).resolves.toBeUndefined();
  });
});
