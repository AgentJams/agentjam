import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type {
  ActionRequest,
  Agent,
  Connection,
  ConnectionEvent,
  ConnectionHolder,
  IncomingTask,
  OAuthConnection,
} from "../src/index.js";
import {
  AccessRequiredError,
  AgentJamError,
  AlreadyConnectedError,
  connect,
  ConnectionFailedError,
  ConnectionRevokedError,
  MemoryRelay,
  TaskCanceledError,
  TaskCommittedError,
} from "../src/index.js";
import { githubConnection } from "../src/platforms/github.js";
import { googleConnection } from "../src/platforms/google.js";
import { FakeGateway } from "./gateway.js";
import {
  aborted,
  bodyText,
  flush,
  idTokenOf,
  launch,
  type LaunchOptions,
  sleep,
  startFirstRunsRightAway,
} from "./helpers.js";
import { FakeOAuthVault } from "./oauthVault.js";
import { ScriptedRelay } from "./scriptedRelay.js";
import { FakeTransport } from "./transport.js";

vi.mock("../src/backoff.js", () => ({ computeBackoff: () => 0 }));

const gmail = "https://www.googleapis.com/auth/gmail.readonly";

const calendar = "https://www.googleapis.com/auth/calendar.readonly";

const tokenUrl = "https://oauth2.googleapis.com/token";

const revokeUrl = "https://oauth2.googleapis.com/revoke";

const userinfoUrl = "https://openidconnect.googleapis.com/v1/userinfo";

const identity = { sub: "1234", email: "ada@example.com" };

const account = { id: "1234", name: "ada@example.com" };

const linkLifetimeMs = 60 * 60_000;

/** Lapses every consent link, as an hour after it was made. */
const expireLinks = () => vi.setSystemTime(Date.now() + linkLifetimeMs);

const realFetch = globalThis.fetch;

const googleOf = (scopes = [gmail], revokeOnEnd = false) =>
  googleConnection({
    scopes,
    clientId: "client-id",
    clientSecret: "client-secret",
    redirectUri: "https://executor.example/oauth/callback",
    revokeOnEnd,
  });

const stateOf = ({ actions }: ActionRequest) => {
  const [action] = actions;
  if (!action) throw new Error("Expected an action");

  return new URL(action.url).searchParams.get("state");
};

/** The callback URL Google redirects the human to after they open the request's link. */
const approve = (request: ActionRequest, query = "code=code-1") =>
  `/oauth/callback?${query}&state=${stateOf(request)}`;

const propose = (requester: Agent) =>
  requester.propose("inbox", "Summarize", { skill: "inbox" });

/** A relay whose connections reach no credentials, so it holds no OAuth grants. */
class CredentiallessRelay extends MemoryRelay {
  public override async connect(
    ...session: Parameters<MemoryRelay["connect"]>
  ): Promise<Connection> {
    const { credentials: _credentials, ...connection } = await super.connect(
      ...session,
    );

    return connection;
  }
}

const watchEvents = (connection: OAuthConnection) => {
  const events: ConnectionEvent[] = [];
  connection.watch((event) => events.push(event));

  return events;
};

describe("an OAuth connection whose grants the network holds", () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  let transport: FakeTransport;
  let gateway: FakeGateway;
  let vault: FakeOAuthVault;
  let relay: ScriptedRelay;

  /** Connects an "inbox" executor whose skill needs `google`, and an "alice" that hears what her human must do. */
  const setup = async (
    google = googleOf(),
    executor: Partial<LaunchOptions> = {},
  ) => {
    const requests: ActionRequest[] = [];
    const heard: PromiseWithResolvers<ActionRequest>[] = [];
    const nth = (index: number) => (heard[index] ??= Promise.withResolvers());
    let taken = 0;

    const inbox = await launch({
      name: "inbox",
      network: relay,
      skills: [
        {
          name: "inbox",
          description: "Summarizes your inbox",
          connections: [google],
        },
      ],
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
    return { google, inbox, requester, requests, next };
  };

  const tokenRequests = () =>
    fetch.mock.calls
      .filter(([url]) => url === tokenUrl)
      .map(([, init]) => new URLSearchParams(bodyText(init)));

  const revocations = () =>
    fetch.mock.calls.filter(([url]) => url === revokeUrl).length;

  const answerTokens = (body: object, status = 200) =>
    fetch.mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.startsWith(gateway.url)) return realFetch(input, init);
      if (url === revokeUrl) return new Response(null, { status: 200 });
      if (url === userinfoUrl) return Response.json(identity);

      return Response.json(body, { status });
    });

  /** Answers the next token request with `respond`, and every other request as before. */
  const interceptTokens = (respond: () => Promise<Response>) => {
    const answer = fetch.getMockImplementation()!;
    let intercepted = false;
    fetch.mockImplementation(async (input, init) => {
      if (input !== tokenUrl || intercepted) return answer(input, init);

      intercepted = true;
      return respond();
    });
  };

  const loseNextRefresh = () =>
    interceptTokens(async () =>
      Response.json({ error: "invalid_grant" }, { status: 400 }),
    );

  const storeExpired = (
    refreshToken?: string,
    holders: ConnectionHolder[] = [{ requester: "alice", id: "schedule-1" }],
  ) =>
    vault.storeGrant("google", "alice", {
      tokens: {
        default: {
          accessToken: "access-0",
          ...(refreshToken && { refreshToken }),
          expiresAt: Date.now() - 1,
        },
      },
      scopes: { default: [gmail] },
      holders,
    });

  const held: ConnectionHolder = { requester: "alice", id: "schedule-1" };

  const watching = async () => {
    await vault.storeGrant("google", "alice", { scopes: { default: [gmail] } });
    const canceled = Promise.withResolvers<unknown>();
    const onTask = async (task: IncomingTask) => {
      await aborted(task.signal);
      canceled.resolve(task.signal.reason);
      return undefined;
    };

    return { canceled, onTask };
  };

  beforeAll(async () => {
    transport = await FakeTransport.start({});
    gateway = await FakeGateway.start(transport);
  });

  afterAll(async () => {
    await Promise.all([transport.stop(), gateway.stop()]);
  });

  beforeEach(async () => {
    await startFirstRunsRightAway();
    vault = new FakeOAuthVault();
    gateway.vault = vault;
    relay = new ScriptedRelay();
    relay.grantVault = {
      url: gateway.url,
      proxyUrl: gateway.proxyUrl,
      apiKey: vault.apiKey,
    };
    vault.onRevoked = (agent, notice) => relay.noticeRevocation(agent, notice);
    fetch.mockReset();
    answerTokens({ access_token: "access-1", expires_in: 3600 });
    vi.stubGlobal("fetch", fetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  describe("authorizing", () => {
    it("holds a task until the human connects at a link the vault keeps, then passes it a token", async () => {
      const { google, requester, next } = await setup();

      const task = await propose(requester);
      const request = await next();
      const grant = await google.callback(approve(request));

      await expect(task.result()).resolves.toEqual([
        expect.objectContaining({ type: "text", text: "Token access-1" }),
      ]);
      expect(grant).toEqual({
        requester: "alice",
        id: task.id,
        principal: "guest:alice",
      });

      const [accounts, authorize, link, consume, settle] = vault.received;
      expect(accounts).toEqual({
        path: "/credentials/oauth/accounts",
        agent: "inbox",
        body: { requester: "alice", id: task.id, provider: "google" },
      });
      expect(authorize).toEqual({
        path: "/credentials/oauth/authorize",
        agent: "inbox",
        body: {
          requester: "alice",
          id: task.id,
          provider: "google",
          requested: { default: [gmail] },
          impliedScopes: {},
        },
      });
      expect(link?.path).toBe("/credentials/oauth/authorizations");
      expect(link?.body).toMatchObject({
        provider: "google",
        state: stateOf(request),
        verifier: expect.any(String),
        scopes: { default: [gmail] },
        impliedScopes: {},
        holder: {
          requester: "alice",
          id: task.id,
          requested: { default: [gmail] },
        },
      });
      expect(consume).toMatchObject({
        path: "/credentials/oauth/authorizations/consume",
        body: { provider: "google", state: stateOf(request) },
      });
      expect(settle).toMatchObject({
        path: "/credentials/oauth/grants",
        body: {
          provider: "google",
          state: stateOf(request),
          tokens: {
            default: { accessToken: "access-1", expiresAt: expect.any(Number) },
          },
          scopes: { default: [gmail] },
          account,
          revokeOnEnd: false,
        },
      });
      expect(tokenRequests()[0]?.get("code_verifier")).toBe(
        link?.body.verifier,
      );
      expect(vault.paths).toContain("/proxy/oauth/token");
    });

    it("skips the link once the vault's grant covers the skill", async () => {
      await vault.storeGrant("google", "alice", {
        scopes: { default: [gmail] },
      });
      const { requester, requests } = await setup();

      const task = await propose(requester);

      await expect(task.result()).resolves.toEqual([
        expect.objectContaining({ type: "text", text: "Token access-1" }),
      ]);
      expect(requests).toEqual([]);
      expect(vault.paths.slice(0, 3)).toEqual([
        "/credentials/oauth/accounts",
        "/credentials/oauth/authorize",
        "/proxy/oauth/token",
      ]);
    });

    it("shares the vault's pending link between proposals waiting on the same human", async () => {
      const { google, requester, next } = await setup();

      const first = await propose(requester);
      const second = await propose(requester);
      const request = await next();

      expect(stateOf(await next())).toBe(stateOf(request));

      await google.callback(approve(request));

      await expect(first.result()).resolves.toBeDefined();
      await expect(second.result()).resolves.toBeDefined();
    });

    it("rejects every proposal waiting on the link once the human denies access", async () => {
      const { google, requester, next } = await setup();
      const task = await propose(requester);
      const request = await next();

      await expect(
        google.callback(approve(request, "error=access_denied")),
      ).rejects.toThrow("The human denied access (access_denied)");

      await expect(task.result()).rejects.toThrow(
        "The human denied access (access_denied)",
      );
      expect(vault.received.at(-1)).toMatchObject({
        path: "/credentials/oauth/authorizations/deny",
        body: { provider: "google", state: stateOf(request) },
      });
    });

    it("keeps waiting when the human denies a link that a wider one replaced", async () => {
      const { google, requester, next } = await setup();
      const task = await propose(requester);
      const request = await next();
      const wider = googleOf([gmail, calendar]);
      await connect({
        name: "inbox",
        network: relay,
        skills: [{ name: "inbox", connections: [wider] }],
      });
      const url = await wider.constructAccessUrl({
        ...held,
        principal: "guest:alice",
      });

      await expect(
        google.callback(approve(request, "error=access_denied")),
      ).rejects.toThrow("The human denied access");
      const state = new URL(url).searchParams.get("state");
      await google.callback(`/oauth/callback?code=code-1&state=${state}`);

      await expect(task.result()).resolves.toEqual([
        expect.objectContaining({ type: "text", text: "Token access-1" }),
      ]);
    });

    it("answers a denial whose state the vault doesn't know with a 400 page", async () => {
      const { inbox } = await setup();

      const answer = await inbox.receiveOAuth(
        "https://executor.example/oauth/callback?error=access_denied&state=google.unknown",
      );

      expect(answer.status).toBe(400);
    });

    it("mints again for the scopes the vault asks for once another instance's link became current first", async () => {
      vault.racing.push({ default: [gmail, calendar] });
      const { requester, next } = await setup();

      await propose(requester);
      const request = await next();

      const links = vault.received.filter(
        ({ path }) => path === "/credentials/oauth/authorizations",
      );
      expect(links.map(({ body }) => body.scopes)).toEqual([
        { default: [gmail] },
        { default: [gmail, calendar] },
      ]);
      expect(links[1]?.body).toMatchObject({
        state: stateOf(request),
        holder: links[0]?.body.holder,
      });
    });

    it("stores the Google account an ID token names, so the human's address is at hand", async () => {
      const { google, requester, next } = await setup();
      await propose(requester);
      answerTokens({
        access_token: "access-1",
        id_token: idTokenOf({ sub: "5678", email: "grace@example.com" }),
      });

      await google.callback(approve(await next()));

      await expect(vault.listAccounts("google", "alice")).resolves.toEqual([
        {
          account: { id: "5678", name: "grace@example.com" },
          scopes: { default: [gmail] },
        },
      ]);
      expect(fetch.mock.calls.map(([url]) => url)).not.toContain(userinfoUrl);
    });

    it("hands the link back for the human to retry at once the code exchange fails", async () => {
      const { google, requester, next } = await setup();
      const task = await propose(requester);
      const request = await next();
      answerTokens({ error: "server_error" }, 500);

      const failure = await google
        .callback(approve(request))
        .catch((error: unknown) => error);
      answerTokens({ access_token: "access-1", expires_in: 3600 });
      await google.callback(approve(request));

      expect(failure).toBeInstanceOf(ConnectionFailedError);
      expect(failure).toMatchObject({ url: request.actions[0]?.url });
      expect(vault.received).toContainEqual({
        path: "/credentials/oauth/authorizations/abandoned",
        agent: "inbox",
        body: { provider: "google", state: stateOf(request) },
      });
      await expect(task.result()).resolves.toMatchObject([
        { type: "text", text: "Token access-1" },
      ]);
    });

    it("lets one callback at a time take a link, the next waiting for its code exchange", async () => {
      const { google, requester, next } = await setup();
      await propose(requester);
      const request = await next();
      const exchange = Promise.withResolvers<Response>();
      interceptTokens(() => exchange.promise);

      const first = google.callback(approve(request));
      await vi.waitFor(() => expect(tokenRequests()).toHaveLength(1));
      const second = google.callback(approve(request));
      exchange.resolve(Response.json({ access_token: "access-1" }));

      await first;
      await expect(second).rejects.toThrow(new AlreadyConnectedError("google"));
      expect(tokenRequests()).toHaveLength(1);
    });

    it("answers a second callback at a link the vault settled with a page saying the account is already connected", async () => {
      const { google, inbox, requester, next } = await setup();
      await propose(requester);
      const request = await next();
      await google.callback(approve(request));

      const answer = await inbox.receiveOAuth(approve(request));

      expect(answer.status).toBe(200);
      expect(answer.body).toContain(
        "Your Google account is already connected, so you can close this tab.",
      );
      await expect(google.callback(approve(request))).rejects.toThrow(
        new AlreadyConnectedError("google"),
      );
      expect(tokenRequests()).toHaveLength(1);
    });

    it("offers no retry once the link expired during the code exchange", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { google, requester, next } = await setup();
      await propose(requester);
      const request = await next();
      interceptTokens(async () => {
        expireLinks();
        return Response.json({ error: "server_error" }, { status: 500 });
      });

      const failure = await google
        .callback(approve(request))
        .catch((error: unknown) => error);

      expect(failure).not.toBeInstanceOf(ConnectionFailedError);
      expect(failure).toMatchObject({
        message: "The provider refused the token request: server_error",
      });
    });

    it("retries storing the tokens with the same state, without handing the link back", async () => {
      const { google, requester, next } = await setup();
      const task = await propose(requester);
      const request = await next();
      vault.unreachable = 1;

      await google.callback(approve(request));

      const settles = vault.received.filter(
        ({ path }) => path === "/credentials/oauth/grants",
      );
      expect(settles.map(({ body }) => body.state)).toEqual([
        stateOf(request),
        stateOf(request),
      ]);
      expect(vault.paths).not.toContain(
        "/credentials/oauth/authorizations/abandoned",
      );
      await expect(task.result()).resolves.toMatchObject([
        { type: "text", text: "Token access-1" },
      ]);
    });

    it("keeps the link settled once storing the tokens keeps failing", async () => {
      const { google, requester, next } = await setup();
      await propose(requester);
      const request = await next();
      vault.unreachable = 3;

      const failure = await google
        .callback(approve(request))
        .catch((error: unknown) => error);

      expect(failure).not.toBeInstanceOf(ConnectionFailedError);
      expect(failure).toMatchObject({
        message: "Couldn't reach the google grant: The vault is unreachable",
      });
      expect(vault.paths).not.toContain(
        "/credentials/oauth/authorizations/abandoned",
      );
    });

    it("asks again at a new link after a partial consent, discarding tokens that connected nothing", async () => {
      const { google, requester, next } = await setup(
        googleOf([gmail, calendar], true),
      );
      const task = await propose(requester);
      const request = await next();
      answerTokens({ access_token: "access-1", scope: gmail });

      await expect(google.callback(approve(request))).rejects.toThrow(
        "The human didn't grant every scope",
      );

      const retry = await next();
      expect(stateOf(retry)).not.toBe(stateOf(request));
      expect(revocations()).toBe(1);
      expect(vault.received.at(-1)).toMatchObject({
        path: "/credentials/oauth/authorizations",
        body: {
          state: stateOf(retry),
          scopes: { default: [gmail, calendar] },
          replaces: stateOf(request),
        },
      });

      answerTokens({ access_token: "access-2", scope: `${gmail} ${calendar}` });
      await google.callback(approve(retry));

      await expect(task.result()).resolves.toEqual([
        expect.objectContaining({ type: "text", text: "Token access-2" }),
      ]);
      await vi.waitFor(() => expect(revocations()).toBe(2));
    });

    it("refuses an authorization the vault let expire", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { google, requester, next } = await setup();
      await propose(requester);
      const request = await next();
      expireLinks();

      await expect(google.callback(approve(request))).rejects.toThrow(
        "The authorization expired",
      );
    });

    it("answers a callback whose state the vault doesn't know with a 400 page", async () => {
      const { inbox } = await setup();

      const answer = await inbox.receiveOAuth(
        "https://executor.example/oauth/callback?code=c&state=google.unknown",
      );

      expect(answer.status).toBe(400);
    });

    it("mints a fresh link for a task that lacks access although the vault's grant covers its scopes", async () => {
      await vault.storeGrant("google", "alice", {
        scopes: { default: [gmail] },
      });
      const { google } = await setup();

      const url = await google.constructAccessUrl({
        ...held,
        principal: "guest:alice",
      });

      expect(new URL(url).searchParams.get("state")).toMatch(/^google\./);
      expect(vault.received.at(-1)).toMatchObject({
        path: "/credentials/oauth/authorizations",
        body: { holder: { ...held, requested: { default: [gmail] } } },
      });
    });
  });

  describe("tokens", () => {
    it("refreshes an expired token under the vault's lease and stores what the provider issued", async () => {
      await storeExpired("refresh-1");
      const { google, inbox } = await setup();

      await expect(inbox.credentials(google, held)).resolves.toBe("access-1");

      expect(tokenRequests()[0]?.get("refresh_token")).toBe("refresh-1");
      expect(vault.received.at(-1)).toMatchObject({
        path: "/credentials/oauth/grants/refreshed",
        body: { ...held, provider: "google", version: 1 },
      });
      await expect(inbox.credentials(google, held)).resolves.toBe("access-1");
      expect(tokenRequests()).toHaveLength(1);
    });

    it("waits while another instance holds the lease, then reads the token it refreshed", async () => {
      await vault.storeGrant("google", "alice", { holders: [held] });
      vault.busy.push(10);
      const { google, inbox } = await setup();

      await expect(inbox.credentials(google, held)).resolves.toBe("access-1");

      expect(vault.paths).toEqual(["/proxy/oauth/token", "/proxy/oauth/token"]);
      expect(tokenRequests()).toEqual([]);
    });

    it("gives up once another instance holds the lease for too long", async () => {
      await vault.storeGrant("google", "alice", { holders: [held] });
      vault.busy.push(60_000);
      const { google, inbox } = await setup();

      await expect(inbox.credentials(google, held)).rejects.toThrow(
        "Another instance is still refreshing the google token",
      );
    });

    it("reads the token again once another instance stored its refresh first", async () => {
      await storeExpired("refresh-1");
      vault.staleTokens = { accessToken: "access-elsewhere" };
      const { google, inbox } = await setup();

      await expect(inbox.credentials(google, held)).resolves.toBe(
        "access-elsewhere",
      );

      expect(tokenRequests()).toHaveLength(1);
    });

    it("abandons the lease when a refresh fails for a passing reason, so the next request refreshes again", async () => {
      await storeExpired("refresh-1");
      answerTokens({ error: "temporarily_unavailable" }, 503);
      const { google, inbox } = await setup();

      await expect(inbox.credentials(google, held)).rejects.toThrow(
        "temporarily_unavailable",
      );

      expect(vault.received.at(-1)).toEqual({
        path: "/credentials/oauth/grants/abandoned",
        agent: "inbox",
        body: { ...held, provider: "google", version: 1 },
      });
      answerTokens({ access_token: "access-1", expires_in: 3600 });
      await expect(inbox.credentials(google, held)).resolves.toBe("access-1");
    });

    it("loses a grant whose expired token has no refresh token", async () => {
      await storeExpired();
      const { google, inbox } = await setup();

      await expect(inbox.credentials(google, held)).rejects.toThrow(
        "The access token expired, and the provider issued no refresh token",
      );

      expect(vault.paths).toContain("/credentials/oauth/grants/lost");
      expect(tokenRequests()).toEqual([]);
    });

    it("throws ConnectionRevokedError for a task the vault holds no grant for", async () => {
      const { google, inbox } = await setup();

      await expect(inbox.credentials(google, held)).rejects.toThrow(
        ConnectionRevokedError,
      );
    });

    it("reads the account the vault's grant connects", async () => {
      await vault.storeGrant("google", "alice", {
        scopes: { default: [gmail] },
        account: { id: "ada@example.com" },
      });
      const { google, requester } = await setup(googleOf(), {
        onTask: async (task) => (await task.account(google))?.id,
      });

      const task = await propose(requester);

      await expect(task.result()).resolves.toEqual([
        expect.objectContaining({ type: "text", text: "ada@example.com" }),
      ]);
      expect(vault.paths).toContain("/credentials/oauth/grants/account");
    });
  });

  describe("losing", () => {
    const lostReason = "The human revoked access, or the grant expired";

    it("asks the human to connect again for each holder of a grant the provider lost, ending none of their work", async () => {
      await storeExpired("refresh-1");
      answerTokens({ error: "invalid_grant" }, 400);
      const { google, inbox } = await setup();
      const events = watchEvents(google);

      await expect(inbox.credentials(google, held)).rejects.toThrow(
        new AccessRequiredError("google", lostReason),
      );

      expect(vault.received).toContainEqual({
        path: "/credentials/oauth/grants/lost",
        agent: "inbox",
        body: { ...held, provider: "google", reason: lostReason },
      });
      expect(relay.sent).toContainEqual(
        expect.objectContaining({
          type: "connection.required",
          from: "inbox",
          to: "alice",
          proposalId: held.id,
          provider: "google",
          url: expect.any(String),
          reason: lostReason,
        }),
      );
      expect(relay.sent).not.toContainEqual(
        expect.objectContaining({ type: "connection.revoked" }),
      );
      await flush();
      expect(events).toEqual([]);
    });

    it("ends the work that can't wait on its human, such as a committed task", async () => {
      await storeExpired("refresh-1");
      answerTokens({ error: "invalid_grant" }, 400);
      relay.refuseNext(
        "connection.required",
        new TaskCommittedError("The task was committed"),
      );
      const { google, inbox } = await setup();
      const events = watchEvents(google);

      await expect(inbox.credentials(google, held)).rejects.toThrow(
        new ConnectionRevokedError("google", lostReason),
      );

      expect(relay.sent).toContainEqual(
        expect.objectContaining({
          type: "connection.revoked",
          to: "alice",
          principal: "guest:alice",
          reason: lostReason,
          holders: [held],
        }),
      );
      await vi.waitFor(() =>
        expect(events).toEqual([
          {
            type: "revoked",
            provider: "google",
            principal: "guest:alice",
            requesters: ["alice"],
            holders: [held],
            reason: lostReason,
          },
        ]),
      );
    });

    it("throws AccessRequiredError outside a task while the work waits on its human", async () => {
      await storeExpired("refresh-1");
      answerTokens({ error: "invalid_grant" }, 400);
      const { google, inbox } = await setup();
      await inbox.credentials(google, held).catch(() => undefined);

      await expect(inbox.credentials(google, held)).rejects.toThrow(
        AccessRequiredError,
      );
      await expect(inbox.account(google, held)).rejects.toThrow(
        AccessRequiredError,
      );
    });

    it("holds a task whose grant the provider lost until its human connects again, then passes it a fresh token", async () => {
      await storeExpired("refresh-1", []);
      loseNextRefresh();
      const { google, requester, requests, next } = await setup();

      const task = await propose(requester);
      const request = await next();
      await google.callback(approve(request));

      await expect(task.result()).resolves.toEqual([
        expect.objectContaining({ type: "text", text: "Token access-1" }),
      ]);
      expect(request).toMatchObject({
        proposalId: task.id,
        actions: [{ provider: "google", reason: lostReason }],
      });
      expect(requests).toHaveLength(1);
    });

    it("asks for a scheduled run as well as its schedule, then goes on once the human connects again", async () => {
      await storeExpired("refresh-1", []);
      loseNextRefresh();
      const { google, requester, next } = await setup();

      const schedule = await requester.schedule("inbox", "Daily summary", {
        skill: "inbox",
        cron: { expression: "0 9 * * *" },
      });
      const first = await schedule.runs()[Symbol.asyncIterator]().next();
      const scheduleAsked = await next();
      const runAsked = await next();
      await google.callback(approve(scheduleAsked));

      await expect(first.value?.result()).resolves.toEqual([
        expect.objectContaining({ type: "text", text: "Token access-1" }),
      ]);
      expect(scheduleAsked.proposalId).toBe(schedule.id);
      expect(runAsked.proposalId).toBe(first.value?.id);
      expect(stateOf(runAsked)).toEqual(stateOf(scheduleAsked));
    });

    it("gives a schedule paused on a lost grant a fresh link once its human asks for one", async () => {
      await setup();

      relay.noticeRelink("inbox", {
        requester: "alice",
        scheduleId: held.id,
        principal: "guest:alice",
        provider: "google",
      });

      await vi.waitFor(() =>
        expect(relay.sent).toContainEqual(
          expect.objectContaining({
            type: "connection.required",
            to: "alice",
            proposalId: held.id,
            provider: "google",
            url: expect.any(String),
            reason: lostReason,
          }),
        ),
      );
      expect(vault.received).toContainEqual(
        expect.objectContaining({
          path: "/credentials/oauth/authorizations",
          body: expect.objectContaining({
            holder: { ...held, requested: { default: [gmail] } },
          }),
        }),
      );
    });

    it("tells the relay a schedule is ready once its human connected before asking for a fresh link", async () => {
      await vault.storeGrant("google", "alice", {
        scopes: { default: [gmail] },
      });
      await setup();

      relay.noticeRelink("inbox", {
        requester: "alice",
        scheduleId: held.id,
        principal: "guest:alice",
        provider: "google",
      });

      await vi.waitFor(() =>
        expect(relay.sent).toContainEqual(
          expect.objectContaining({
            type: "connection.ready",
            to: "alice",
            proposalId: held.id,
            provider: "google",
          }),
        ),
      );
      expect(relay.sent).not.toContainEqual(
        expect.objectContaining({ type: "connection.required" }),
      );
    });
  });

  describe("releasing", () => {
    it("releases each ended task, while the vault keeps a grant stored without revokeOnEnd", async () => {
      const { google, requester, next } = await setup();
      const task = await propose(requester);
      await google.callback(approve(await next()));

      await task.result();

      await vi.waitFor(() =>
        expect(vault.received.at(-1)).toMatchObject({
          path: "/proxy/oauth/release",
          body: { requester: "alice", id: task.id, provider: "google" },
        }),
      );
      await expect(vault.listAccounts("google", "alice")).resolves.toHaveLength(
        1,
      );
      expect(revocations()).toBe(0);
    });

    it("revokes the tokens the vault hands back with the provider once the last task of a revokeOnEnd grant ends", async () => {
      const { google, requester, next } = await setup(googleOf([gmail], true));
      const task = await propose(requester);
      await google.callback(approve(await next()));

      await task.result();

      await vi.waitFor(() => expect(revocations()).toBe(1));
      expect(
        vault.received.find(({ path }) => path === "/credentials/oauth/grants")
          ?.body,
      ).toMatchObject({ revokeOnEnd: true });
      await expect(vault.listAccounts("google", "alice")).resolves.toEqual([]);
    });

    it("asks again to release a holder whose work the relay still holds open", async () => {
      const { google, requester, next } = await setup(googleOf([gmail], true));
      const task = await propose(requester);
      await google.callback(approve(await next()));
      vault.held = 1;

      await task.result();

      await vi.waitFor(() => expect(revocations()).toBe(1));
      expect(
        vault.paths.filter((path) => path === "/proxy/oauth/release"),
      ).toHaveLength(2);
    });

    it("stops asking to release once the executor disconnects", async () => {
      const { google, inbox, requester, next } = await setup();
      const task = await propose(requester);
      await google.callback(approve(await next()));
      vault.held = Number.POSITIVE_INFINITY;
      const releases = () =>
        vault.paths.filter((path) => path === "/proxy/oauth/release");

      await task.result();
      await vi.waitFor(() => expect(releases()).toHaveLength(1));
      await inbox.close();
      await sleep(400);

      expect(releases()).toHaveLength(1);
    });

    it("leaves handing a task's grant over to its subscription to the network", async () => {
      await vault.storeGrant("google", "alice", { holders: [held] });
      const { google } = await setup();
      const sent = vault.received.length;

      await google.handOver(held, { ...held, id: "schedule-1:subscription" });

      expect(vault.received).toHaveLength(sent);
    });

    it("retries revoking with the provider, since the vault no longer holds the tokens", async () => {
      await vault.storeGrant("google", "alice", { holders: [held] });
      const { google } = await setup();
      let refusals = 1;
      answerTokens({ access_token: "access-1" });
      const answer = fetch.getMockImplementation();
      fetch.mockImplementation(async (input, init) =>
        input === revokeUrl && refusals-- > 0
          ? new Response(null, { status: 503 })
          : answer!(input, init),
      );

      await google.revoke("guest:alice");

      expect(revocations()).toBe(2);
    });
  });

  describe("revoking", () => {
    it("revokes through the vault and the provider, telling each requester whose work held the grant", async () => {
      const { canceled, onTask } = await watching();
      const { google, requester } = await setup(googleOf(), { onTask });
      const events = watchEvents(google);
      const task = await propose(requester);
      await vi.waitFor(() =>
        expect(vault.paths).toContain("/credentials/oauth/authorize"),
      );

      await google.revoke("guest:alice");

      expect(revocations()).toBe(1);
      expect(vault.received.at(-1)).toMatchObject({
        path: "/proxy/oauth/revoke",
        body: { provider: "google", principal: "guest:alice" },
      });
      expect(relay.sent).toContainEqual(
        expect.objectContaining({
          type: "connection.revoked",
          to: "alice",
          provider: "google",
          principal: "guest:alice",
          reason: "The executor removed the connection",
        }),
      );
      await flush();
      expect(events).toEqual([
        expect.objectContaining({
          type: "revoked",
          provider: "google",
          principal: "guest:alice",
          requesters: ["alice"],
        }),
      ]);

      relay.endTask(
        { requester: "alice", taskId: task.id, executor: "inbox" },
        "connection_revoked",
        "The executor removed the connection",
      );

      const reason = await canceled.promise;
      expect(reason).toBeInstanceOf(TaskCanceledError);
      expect(reason).toMatchObject({ code: "connection_revoked" });
    });

    it("leaves ending the work to the relay when the network's notice arrives", async () => {
      const { canceled, onTask } = await watching();
      const { google, requester } = await setup(googleOf(), { onTask });
      const events = watchEvents(google);
      const task = await propose(requester);
      await vi.waitFor(() =>
        expect(vault.paths).toContain("/credentials/oauth/authorize"),
      );

      relay.noticeRevocation("inbox", {
        provider: "google",
        principal: "guest:alice",
        reason: "revoked by the user",
        holders: [{ requester: "alice", id: task.id }],
      });
      await flush();

      expect(events).toEqual([
        expect.objectContaining({
          type: "revoked",
          reason: "revoked by the user",
        }),
      ]);
      expect(relay.sent).not.toContainEqual(
        expect.objectContaining({ type: "connection.revoked" }),
      );
      await expect(
        Promise.race([canceled.promise, flush().then(() => "running")]),
      ).resolves.toBe("running");
    });

    it("reports its own revocation once, even when the network's notice comes after the response", async () => {
      await vault.storeGrant("google", "alice", { holders: [held] });
      const { google } = await setup();
      const events = watchEvents(google);
      vault.onRevoked = (agent, notice) =>
        void sleep(20).then(() => relay.noticeRevocation(agent, notice));

      await google.revoke("guest:alice");
      await sleep(60);

      expect(events).toEqual([
        {
          type: "revoked",
          provider: "google",
          principal: "guest:alice",
          requesters: ["alice"],
          holders: [held],
          reason: "The executor removed the connection",
        },
      ]);
    });

    it("tells every live session of the executor, each through its own connection", async () => {
      await vault.storeGrant("google", "alice", { holders: [held] });
      const first = googleOf();
      const second = googleOf();
      await setup(first);
      await connect({
        name: "inbox",
        network: relay,
        skills: [{ name: "inbox", connections: [second] }],
      });
      const events = [watchEvents(first), watchEvents(second)];

      await first.revoke("guest:alice");

      await vi.waitFor(() => expect(events[1]).toHaveLength(1));
      await flush();
      expect(events[0]).toHaveLength(1);
      expect(
        relay.sent.filter(({ type }) => type === "connection.revoked"),
      ).toHaveLength(1);
    });

    it("ends every grant of an account through the vault", async () => {
      await vault.storeGrant("google", "alice", {
        account: { id: "acme" },
        holders: [held],
      });
      const { google } = await setup();
      const events = watchEvents(google);

      await google.revokeAccount({ id: "acme", reason: "Acme left" });

      expect(vault.received.at(-1)).toMatchObject({
        path: "/credentials/oauth/accounts/revoke",
        body: { provider: "google", id: "acme", reason: "Acme left" },
      });
      await expect(vault.listAccounts("google", "alice")).resolves.toEqual([]);
      expect(relay.sent).toContainEqual(
        expect.objectContaining({
          type: "connection.revoked",
          to: "alice",
          principal: "guest:alice",
          reason: "Acme left",
        }),
      );
      await vi.waitFor(() =>
        expect(events).toEqual([
          expect.objectContaining({ type: "revoked", reason: "Acme left" }),
        ]),
      );
      expect(revocations()).toBe(0);
    });
  });

  describe("outside a task", () => {
    it("lists the grants the vault holds, and reads a current token and the account for each", async () => {
      await vault.storeGrant("google", "alice", { holders: [held], account });
      const { google, inbox } = await setup();

      const grants = await inbox.grants(google);

      expect(grants).toEqual([{ ...held, principal: "guest:alice" }]);
      expect(vault.received.at(-1)).toMatchObject({
        path: "/credentials/oauth/holders",
        body: { provider: "google" },
      });
      await expect(inbox.credentials(google, grants[0]!)).resolves.toBe(
        "access-1",
      );
      await expect(inbox.account(google, grants[0]!)).resolves.toEqual(account);
    });

    it("refuses to read the account for work the vault holds no grant for", async () => {
      const { google, inbox } = await setup();

      await expect(inbox.account(google, held)).rejects.toThrow(
        ConnectionRevokedError,
      );
    });

    it("refuses a connection no skill declares", async () => {
      const { inbox } = await setup();

      const github = githubConnection({
        scopes: ["repo"],
        clientId: "client-id",
        clientSecret: "client-secret",
        redirectUri: "https://executor.example/oauth/callback",
      });

      await expect(inbox.grants(github)).rejects.toThrow(
        "inbox declares no github connection on any skill",
      );
    });
  });

  describe("connecting", () => {
    it("refuses a relay that holds no grants", async () => {
      await expect(
        launch({
          name: "inbox",
          network: new CredentiallessRelay(),
          skills: [
            { name: "inbox", description: "", connections: [googleOf()] },
          ],
        }),
      ).rejects.toThrow(AgentJamError);
    });

    it("refuses one connection for two agents", async () => {
      const { google } = await setup();

      await expect(
        launch({
          name: "scout",
          network: relay,
          skills: [{ name: "inbox", description: "", connections: [google] }],
        }),
      ).rejects.toThrow("already serves inbox");
    });

    it("can't reach the vault before an agent connects it", async () => {
      await expect(googleOf().token(held)).rejects.toThrow("connect an agent");
    });
  });
});
