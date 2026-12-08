import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type {
  ActionRequest,
  ConnectionEvent,
  ConnectionGrant,
  OAuthConnection,
} from "../src/index.js";
import { ConnectionRevokedError, MemoryRelay } from "../src/index.js";
import { receiveOAuthCallback } from "../src/oauthCallbacks.js";
import { googleConnection } from "../src/platforms/google.js";
import { BoundGrants } from "./boundGrants.js";
import { aborted, bodyText, idTokenOf, launch } from "./helpers.js";

const gmail = "https://www.googleapis.com/auth/gmail.readonly";

const calendar = "https://www.googleapis.com/auth/calendar.readonly";

const revokeUrl = "https://oauth2.googleapis.com/revoke";

const principal = "alice@example.com";

const personal = { id: "1", name: "alice@gmail.com" };

const work = { id: "2", name: "alice@work.example" };

const hostile = {
  id: "3",
  name: `<img src=x onerror="alert(1)">@evil.example`,
};

const escapedHostile =
  "&lt;img src=x onerror=&quot;alert(1)&quot;&gt;@evil.example";

const googleLogo = '<path fill="#4285F4"';

/** The account each authorization code connects, and the access token Google issues for it. */
const consents: Record<string, { account: typeof personal; token: string }> = {
  "code-personal": { account: personal, token: "access-personal" },
  "code-work": { account: work, token: "access-work" },
  "code-hostile": { account: hostile, token: "access-hostile" },
};

const grantOf = (id: string): ConnectionGrant => ({
  requester: "planner",
  id,
  principal,
});

const client = {
  clientId: "client-id",
  clientSecret: "client-secret",
  redirectUri: "https://executor.example/oauth/callback",
};

const setup = (
  options: {
    scopes?: string[];
    select?: boolean;
    label?: string;
    icon?: string;
  } = {},
  grants = new BoundGrants({ principal }),
) => {
  const connection = googleConnection({
    scopes: options.scopes ?? [gmail],
    ...client,
    ...(options.label && { label: options.label }),
    ...(options.icon && { icon: options.icon }),
    ...(options.select && {
      select: ({ input }) =>
        (input as { account?: string } | undefined)?.account,
    }),
  });
  grants.bind(connection);
  const events: ConnectionEvent[] = [];
  connection.watch((event) => events.push(event));

  return { connection, grants, events };
};

const stateOf = (url: string | undefined) => {
  if (url === undefined) throw new Error("Expected a link");

  return new URL(url).searchParams.get("state") ?? "";
};

const callbackOf = (url: string | undefined, code: string) =>
  `/oauth/callback?code=${code}&state=${stateOf(url)}`;

/** Connects the account `code` names for `grant` through the link `authorize` returns. */
const connect = async (
  connection: OAuthConnection,
  grant: ConnectionGrant,
  code: string,
) => connection.callback(callbackOf(await connection.authorize(grant), code));

/** Opens the chooser at `url` with `params`, as the human's browser would. */
const open = async (
  connection: OAuthConnection,
  url: string | undefined,
  params: Record<string, string> = {},
) => {
  const opened = new URL(url ?? "");
  for (const [name, value] of Object.entries(params)) {
    opened.searchParams.set(name, value);
  }

  const response = await connection.respond(opened);
  if (!response) throw new Error("Expected the chooser to answer");

  return response;
};

/** Connects both of alice's accounts, each for its own task, the second the one `code` names. */
const connectBoth = async (connection: OAuthConnection, code = "code-work") => {
  await connect(connection, grantOf("task-personal"), "code-personal");
  const url = await connection.authorize(grantOf("task-work"), {
    account: consents[code]!.account.name,
  });
  await connection.callback(callbackOf(url, code));
};

/** Launches an "inbox" executor whose tasks hold a token for the account their input names until `finish` resolves. */
const launchInbox = async (connection: OAuthConnection) => {
  const relay = new MemoryRelay();
  const finish = Promise.withResolvers<void>();
  const requests: ActionRequest[] = [];

  await launch({
    name: "inbox",
    network: relay,
    skills: [
      {
        name: "triage",
        description: "Triages your email",
        input: z.object({ account: z.string() }),
        connections: [connection],
      },
    ],
    onTask: async (task) => {
      const token = await task.credentials(connection);
      await Promise.race([finish.promise, aborted(task.signal)]);

      return `Token ${token}`;
    },
  });
  const requester = await launch({
    name: "alice",
    network: relay,
    onActionRequired: (request) => {
      requests.push(request);
    },
  });

  /** Proposes a task that uses `account`, connecting it with `code` at the link its human is sent. */
  const propose = async (account: string, code: string) => {
    const task = await requester.propose("inbox", "Triage", {
      skill: "triage",
      input: { account },
    });
    await vi.waitFor(() => expect(requests.at(-1)?.proposalId).toBe(task.id));
    await connection.callback(
      callbackOf(requests.at(-1)?.actions[0]?.url, code),
    );

    return task;
  };

  return { relay, finish, propose };
};

describe("several accounts per provider", () => {
  const fetch = vi.fn<typeof globalThis.fetch>();

  beforeEach(() => {
    fetch.mockReset();
    fetch.mockImplementation(async (url, init) => {
      if (url === revokeUrl) return new Response(null, { status: 200 });

      const code = new URLSearchParams(bodyText(init)).get("code") ?? "";
      const { account, token } = consents[code] ?? consents["code-personal"]!;

      return Response.json({
        access_token: token,
        refresh_token: `refresh-${account.id}`,
        expires_in: 3600,
        scope: `${gmail} ${calendar}`,
        id_token: idTokenOf({ sub: account.id, email: account.name }),
      });
    });
    vi.stubGlobal("fetch", fetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("keeps a second account beside the first, each task using the account it connected", async () => {
    const { connection } = setup();

    await connectBoth(connection);

    await expect(connection.accounts(grantOf("any"))).resolves.toEqual([
      { account: personal, covers: true },
      { account: work, covers: true },
    ]);
    await expect(connection.token(grantOf("task-personal"))).resolves.toBe(
      "access-personal",
    );
    await expect(connection.token(grantOf("task-work"))).resolves.toBe(
      "access-work",
    );
    await expect(connection.account(grantOf("task-work"))).resolves.toEqual(
      work,
    );
  });

  it("pins a proposal to the human's only account without asking", async () => {
    const { connection } = setup();
    await connect(connection, grantOf("task-1"), "code-personal");

    await expect(
      connection.authorize(grantOf("task-2")),
    ).resolves.toBeUndefined();
    await expect(connection.token(grantOf("task-2"))).resolves.toBe(
      "access-personal",
    );
  });

  it("links a human with no account straight to consent, without a chooser", async () => {
    const { connection } = setup();

    const url = await connection.authorize(grantOf("task-1"));

    expect(new URL(url ?? "").origin).toBe("https://accounts.google.com");
    expect(new URL(url ?? "").searchParams.has("login_hint")).toBe(false);
  });

  it("widens the only account's grant at a link that suggests its address", async () => {
    const { connection, grants } = setup();
    await connect(connection, grantOf("task-1"), "code-personal");
    const wider = setup(
      { scopes: [gmail, "https://mail.google.com/"] },
      grants,
    );

    const url = new URL((await wider.connection.authorize(grantOf("t"))) ?? "");

    expect(url.searchParams.get("login_hint")).toBe(personal.name);
    expect(url.searchParams.get("scope")).toContain("https://mail.google.com/");
  });

  describe("the chooser", () => {
    it("asks a human with several accounts to choose, then pins the task to the one they pick", async () => {
      const { connection, events } = setup();
      await connectBoth(connection);
      const grant = grantOf("task-3");

      const chooser = await connection.authorize(grant);
      const page = await open(connection, chooser);

      expect(new URL(chooser ?? "").origin).toBe("https://executor.example");
      expect(page.status).toBe(200);
      expect(page.body).toContain(personal.name);
      expect(page.body).toContain(work.name);
      expect(page.body).toContain("Connect another Google account");

      const picked = await open(connection, chooser, {
        option: "google",
        account: work.id,
      });

      expect(picked.status).toBe(200);
      expect(events.at(-1)).toEqual({
        type: "ready",
        provider: "google",
        grant,
        account: work,
      });
      await expect(connection.token(grant)).resolves.toBe("access-work");
    });

    it("lists each account as a button beside Google's logo, captioned with the provider", async () => {
      const { connection } = setup();
      await connectBoth(connection);

      const page = await open(
        connection,
        await connection.authorize(grantOf("t")),
      );

      expect(page.body).toContain(
        "<title>Choose the Google account this task uses | AgentJam</title>",
      );
      expect(page.body).toContain(
        "<h1>Choose the Google account this task uses</h1>",
      );
      expect(page.body).toContain(
        `<span>${personal.name}</span><span class="caption">Google</span>`,
      );
      expect(page.body).toContain(
        `<span>${work.name}</span><span class="caption">Google</span>`,
      );
      expect(page.body?.split(googleLogo)).toHaveLength(4);
      expect(page.headers).toMatchObject({
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      });
    });

    it("captions an account whose grant lacks some of the scopes as asking for more access", async () => {
      const { grants, connection } = setup();
      await connectBoth(connection);
      const wider = setup(
        { scopes: [gmail, "https://mail.google.com/"] },
        grants,
      );

      const chooser = await wider.connection.authorize(grantOf("t"));
      const page = await open(wider.connection, chooser);

      expect(page.body).toContain(
        `<span>${work.name}</span><span class="caption">Google (asks for more access)</span>`,
      );
    });

    it("escapes an account's name on the chooser and the page saying it's connected", async () => {
      const { connection } = setup();
      await connectBoth(connection, "code-hostile");
      const chooser = await connection.authorize(grantOf("t"));

      const page = await open(connection, chooser);
      const picked = await open(connection, chooser, {
        option: "google",
        account: hostile.id,
      });

      expect(page.body).not.toContain("<img");
      expect(page.body).toContain(`<span>${escapedHostile}</span>`);
      expect(picked.body).not.toContain("<img");
      expect(picked.body).toContain(
        `<h1>You&#39;re all set</h1><p>Your Google account ${escapedHostile} is connected, so you can close this tab.</p>`,
      );
    });

    it("names the provider by the label it's given, beside the icon it's given", async () => {
      const icon = '<svg viewBox="0 0 1 1"><circle r="1"/></svg>';
      const { connection } = setup({ label: "Gmail", icon });
      await connectBoth(connection);

      const page = await open(
        connection,
        await connection.authorize(grantOf("t")),
      );

      expect(page.body).toContain(
        "<h1>Choose the Gmail account this task uses</h1>",
      );
      expect(page.body).toContain(
        `<span class="icon" aria-hidden="true">${icon}</span><span class="option-text"><span>Connect another Gmail account</span>`,
      );
      expect(page.body).not.toContain(googleLogo);
    });

    it("stops listing the accounts once the task is pinned", async () => {
      const { connection } = setup();
      await connectBoth(connection);
      const chooser = await connection.authorize(grantOf("task-3"));
      await open(connection, chooser, { option: "google", account: work.id });

      const again = await open(connection, chooser);

      expect(again.body).toContain(
        "<h1>You&#39;re all set</h1><p>This task already uses an account, so you can close this tab.</p>",
      );
      expect(again.body).not.toContain(personal.name);
    });

    it("refuses a link whose signature doesn't match", async () => {
      const { connection } = setup();
      await connectBoth(connection);
      const chooser = new URL((await connection.authorize(grantOf("t"))) ?? "");
      const state = chooser.searchParams.get("state") ?? "";
      const [body = "", signature = ""] = state.split("~");
      chooser.searchParams.set("state", `${body}~${signature.slice(1)}x`);

      const page = await open(connection, chooser.toString());

      expect(page.status).toBe(400);
      expect(page.body).not.toContain(personal.name);
    });

    it("refuses a link once it expired", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { connection } = setup();
      await connectBoth(connection);
      const chooser = await connection.authorize(grantOf("t"));

      vi.setSystemTime(Date.now() + 61 * 60_000);
      const page = await open(connection, chooser);

      expect(page.status).toBe(400);
      expect(page.body).toContain(
        "<h1>This link expired</h1><p>Ask for a new link to choose the account this task uses.</p>",
      );
    });

    it("sends the human to consent for another account at a link that lets them pick it", async () => {
      const { connection, events } = setup();
      await connectBoth(connection);
      const grant = grantOf("task-3");
      const chooser = await connection.authorize(grant);

      const redirect = await open(connection, chooser, {
        option: "google",
        connect: "1",
      });
      const consentUrl = new URL(redirect.headers?.location ?? "");

      expect(redirect).toEqual({
        status: 302,
        headers: {
          location: consentUrl.toString(),
          "cache-control": "no-store",
        },
      });
      expect(consentUrl.searchParams.get("prompt")).toBe(
        "consent select_account",
      );

      await connection.callback(
        callbackOf(redirect.headers?.location, "code-personal"),
      );

      expect(events.at(-1)).toMatchObject({
        type: "ready",
        grant,
        account: personal,
      });
      await expect(connection.token(grant)).resolves.toBe("access-personal");
    });

    it("is served at the redirect URI through the callback router", async () => {
      const { connection } = setup();
      await connectBoth(connection);
      const chooser = await connection.authorize(grantOf("task-3"));

      const page = await receiveOAuthCallback([connection], chooser ?? "");

      expect(page.status).toBe(200);
      expect(page.body).toContain(work.name);
    });
  });

  describe("an account the proposal names", () => {
    it("pins the proposal to the connected account its input names", async () => {
      const { connection } = setup({ select: true });
      await connectBoth(connection);

      await expect(
        connection.authorize(grantOf("task-3"), {
          input: { account: "ALICE@work.example" },
        }),
      ).resolves.toBeUndefined();
      await expect(connection.token(grantOf("task-3"))).resolves.toBe(
        "access-work",
      );
    });

    it("links straight to connecting a named address that isn't connected", async () => {
      const { connection, events } = setup();
      await connect(connection, grantOf("task-1"), "code-personal");
      const grant = grantOf("task-2");

      const url = await connection.authorize(grant, {
        account: work.name,
      });

      expect(new URL(url ?? "").searchParams.get("login_hint")).toBe(work.name);

      await connection.callback(callbackOf(url, "code-work"));

      expect(events.at(-1)).toMatchObject({
        type: "ready",
        grant,
        account: work,
      });
      await expect(connection.token(grant)).resolves.toBe("access-work");
      await expect(connection.token(grantOf("task-1"))).resolves.toBe(
        "access-personal",
      );
    });

    it("suggests a name matching the provider as an address, since a plain connection has no options", async () => {
      const { connection } = setup();
      await connect(connection, grantOf("task-1"), "code-personal");

      const url = await connection.authorize(grantOf("task-2"), {
        account: "google",
      });

      expect(new URL(url ?? "").searchParams.get("login_hint")).toBe("google");
    });

    it("pins a holder to the account another holder uses", async () => {
      const { connection } = setup();
      await connectBoth(connection);

      await expect(
        connection.authorize(grantOf("auto-draft"), {
          pinTo: grantOf("task-work"),
        }),
      ).resolves.toBeUndefined();
      await expect(connection.token(grantOf("auto-draft"))).resolves.toBe(
        "access-work",
      );
    });
  });

  describe("revoking", () => {
    it("ends only the work pinned to the revoked account", async () => {
      const { connection, events } = setup();
      await connectBoth(connection);

      await connection.revoke(principal, work.id);

      expect(events.at(-1)).toEqual({
        type: "revoked",
        provider: "google",
        principal,
        requesters: ["planner"],
        holders: [{ requester: "planner", id: "task-work" }],
        account: work,
        reason: "The executor removed the connection",
      });
      await expect(
        connection.token(grantOf("task-work")),
      ).rejects.toBeInstanceOf(ConnectionRevokedError);
      await expect(connection.token(grantOf("task-personal"))).resolves.toBe(
        "access-personal",
      );
      await expect(connection.accounts(grantOf("any"))).resolves.toEqual([
        { account: personal, covers: true },
      ]);
    });

    it("revokes every account of the human when no account is named", async () => {
      const { connection, events } = setup();
      await connectBoth(connection);

      await connection.revoke(principal);

      expect(
        events
          .filter(({ type }) => type === "revoked")
          .map((event) => ("account" in event ? event.account : undefined)),
      ).toEqual([personal, work]);
      await expect(connection.accounts(grantOf("any"))).resolves.toEqual([]);
    });
  });

  describe("on a memory relay", () => {
    it("ends only the task pinned to a revoked account, and records the account each task connected", async () => {
      const { connection } = setup({ select: true });
      const { relay, finish, propose } = await launchInbox(connection);
      const personalTask = await propose(personal.name, "code-personal");
      const workTask = await propose(work.name, "code-work");

      await vi.waitFor(() =>
        expect(relay.accountsOf("alice", workTask.id)).toEqual([
          { provider: "google", ...work },
        ]),
      );
      await connection.revoke("guest:alice", work.id);

      await expect(workTask.result()).rejects.toThrow(
        "The executor removed the connection",
      );
      finish.resolve();
      await expect(personalTask.result()).resolves.toMatchObject([
        { text: "Token access-personal" },
      ]);
      expect(relay.accountsOf("alice", personalTask.id)).toEqual([
        { provider: "google", ...personal },
      ]);
    });
  });
});
