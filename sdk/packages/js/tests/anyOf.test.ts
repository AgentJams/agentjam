import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ActionRequest,
  AnyOfConnection,
  ConnectionEvent,
  ConnectionGrant,
  Relay,
} from "../src/index.js";
import {
  anyOfConnections,
  ConnectionRevokedError,
  MemoryRelay,
} from "../src/index.js";
import { receiveOAuthCallback } from "../src/oauthCallbacks.js";
import { googleConnection } from "../src/platforms/google.js";
import { microsoftConnection } from "../src/platforms/microsoft.js";
import { BoundGrants } from "./boundGrants.js";
import { idTokenOf, launch, sleep } from "./helpers.js";
import { ScriptedRelay } from "./scriptedRelay.js";

const principal = "alice@example.com";

const personal = { id: "1", name: "alice@gmail.com" };

const work = { id: "tenant-1.user-1", name: "alice@contoso.com" };

const secondGmail = { id: "2", name: "alice.work@gmail.com" };

const unconnected = "bob@corp.example";

const googleToken = "https://oauth2.googleapis.com/token";

const googleLogo = '<path fill="#4285F4"';

const microsoftLogo = '<path fill="#F25022"';

/** The buttons a chooser page lists, keyed by the option each links to, with the markup inside each. */
const buttonsOf = (body: string | undefined) =>
  [
    ...(body ?? "").matchAll(/<a class="option" href="([^"]*)">(.*?)<\/a>/g),
  ].map(([, href = "", inner = ""]) => ({
    option: new URL(href.replaceAll("&amp;", "&")).searchParams.get("option"),
    inner,
  }));

const client = {
  clientId: "client-id",
  clientSecret: "client-secret",
  redirectUri: "https://executor.example/oauth/callback",
};

const grantOf = (id: string): ConnectionGrant => ({
  requester: "planner",
  id,
  principal,
});

/** Answers each provider's token endpoint with a token for alice's account there. */
const answerTokenRequest = async (url: string | URL | Request) =>
  url === googleToken
    ? Response.json({
        access_token: "access-gmail",
        refresh_token: "refresh-gmail",
        expires_in: 3600,
        scope: "https://www.googleapis.com/auth/gmail.modify",
        id_token: idTokenOf({ sub: personal.id, email: personal.name }),
      })
    : Response.json({
        access_token: "access-outlook",
        refresh_token: "refresh-outlook",
        expires_in: 3600,
        scope: "https://graph.microsoft.com/Mail.ReadWrite",
        id_token: idTokenOf({
          tid: "tenant-1",
          oid: "user-1",
          preferred_username: work.name,
        }),
      });

const setup = (
  select = false,
  overrides: Partial<
    Record<"gmail" | "outlook", { label?: string; icon?: string }>
  > = {},
) => {
  const gmail = googleConnection({
    scopes: ["https://www.googleapis.com/auth/gmail.modify"],
    ...client,
  });
  const outlook = microsoftConnection({
    scopes: ["Mail.ReadWrite"],
    ...client,
  });
  const email = anyOfConnections({
    provider: "email",
    label: "email account",
    options: {
      gmail: { connection: gmail, label: "Gmail", ...overrides.gmail },
      outlook: { connection: outlook, label: "Outlook", ...overrides.outlook },
    },
    ...(select && {
      select: ({ input }) =>
        (input as { account?: string } | undefined)?.account,
    }),
  });
  const grants = new BoundGrants({ principal });
  grants.bind(email);
  const events: ConnectionEvent[] = [];
  email.watch((event) => events.push(event));

  return { email, gmail, outlook, events, grants };
};

/** Opens the chooser at `url` with `params`, as the human's browser would. */
const open = async (
  email: AnyOfConnection,
  url: string | undefined,
  params: Record<string, string> = {},
) => {
  const opened = new URL(url ?? "");
  for (const [name, value] of Object.entries(params)) {
    opened.searchParams.set(name, value);
  }

  const response = await email.respond(opened);
  if (!response) throw new Error("Expected the chooser to answer");

  return response;
};

/** Connects an account through `option` from the chooser for `grant`, which naming no connected account opens. */
const connectThrough = async (
  connection: ReturnType<typeof setup>,
  grant: ConnectionGrant,
  option: "gmail" | "outlook",
) => {
  const { email, gmail, outlook } = connection;
  const chooser = await email.authorize(grant, { account: "unconnected" });
  const redirect = await open(email, chooser, { option, connect: "1" });
  const state = new URL(redirect.headers?.location ?? "").searchParams.get(
    "state",
  );

  await receiveOAuthCallback(
    [email, gmail, outlook],
    `/oauth/callback?code=code-1&state=${state}`,
  );
};

/** Connects an "inbox" executor whose skill needs an email account, and an "alice" that hears what her human must do. */
const launchInbox = async (network: Relay = new ScriptedRelay()) => {
  const connection = setup();
  const first = Promise.withResolvers<ActionRequest>();
  const requests: ActionRequest[] = [];

  await launch({
    name: "inbox",
    network,
    skills: [
      {
        name: "triage",
        description: "Triages your email",
        connections: [connection.email],
      },
    ],
    onTask: async (task) => {
      const { option, account, token } = await task.credentials(
        connection.email,
      );

      return `${option} ${account?.name} ${token}`;
    },
  });
  const requester = await launch({
    name: "alice",
    network,
    onActionRequired: (request) => {
      requests.push(request);
      first.resolve(request);
    },
  });

  return { ...connection, requester, request: first.promise, requests };
};

/** Picks `params` on the chooser at `url`, then completes the consent it redirects to, if any. */
const choose = async (
  { email, gmail, outlook }: ReturnType<typeof setup>,
  url: string | undefined,
  params: Record<string, string>,
) => {
  const response = await open(email, url, params);
  const location = response.headers?.location;
  if (!location) return;

  const state = new URL(location).searchParams.get("state");
  await receiveOAuthCallback(
    [email, gmail, outlook],
    `/oauth/callback?code=code-1&state=${state}`,
  );
};

describe("any-of connections", () => {
  const fetch = vi.fn<typeof globalThis.fetch>();

  beforeEach(() => {
    fetch.mockReset();
    fetch.mockImplementation(answerTokenRequest);
    vi.stubGlobal("fetch", fetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Connects alice's Gmail account `account` for `grant`, which Google issues the next token for. */
  const connectGmailAccount = async (
    connection: ReturnType<typeof setup>,
    grant: ConnectionGrant,
    account: typeof personal,
  ) => {
    fetch.mockImplementationOnce(async () =>
      Response.json({
        access_token: `access-gmail-${account.id}`,
        refresh_token: `refresh-gmail-${account.id}`,
        expires_in: 3600,
        scope: "https://www.googleapis.com/auth/gmail.modify",
        id_token: idTokenOf({ sub: account.id, email: account.name }),
      }),
    );

    await connectThrough(connection, grant, "gmail");
  };

  it("offers a human with no account a way to connect one through each option", async () => {
    const { email } = setup();

    const chooser = await email.authorize(grantOf("task-1"));
    const page = await open(email, chooser);

    expect(new URL(chooser ?? "").origin).toBe("https://executor.example");
    expect(page.body).toContain("Choose the email account this task uses");
    expect(page.body).toContain("Connect a Gmail account");
    expect(page.body).toContain("Connect an Outlook account");
  });

  it("offers to connect another account only through an option the human has one of", async () => {
    const connection = setup();
    await connectThrough(connection, grantOf("task-1"), "gmail");
    await connectGmailAccount(connection, grantOf("task-2"), secondGmail);

    const page = await open(
      connection.email,
      await connection.email.authorize(grantOf("task-3")),
    );

    expect(page.body).toContain("Connect another Gmail account");
    expect(page.body).toContain("Connect an Outlook account");
  });

  it("draws each option's provider logo beside its buttons", async () => {
    const connection = setup();
    await connectThrough(connection, grantOf("task-1"), "gmail");
    await connectThrough(connection, grantOf("task-2"), "outlook");

    const page = await open(
      connection.email,
      await connection.email.authorize(grantOf("task-3")),
    );
    const buttons = buttonsOf(page.body);

    expect(buttons.map(({ option }) => option)).toEqual([
      "gmail",
      "outlook",
      "gmail",
      "outlook",
    ]);
    for (const { option, inner } of buttons) {
      expect(inner).toContain(option === "gmail" ? googleLogo : microsoftLogo);
      expect(inner).not.toContain(
        option === "gmail" ? microsoftLogo : googleLogo,
      );
    }

    expect(buttons[0]?.inner).toContain(
      `<span>${personal.name}</span><span class="caption">Gmail</span>`,
    );
    expect(buttons[1]?.inner).toContain(
      `<span>${work.name}</span><span class="caption">Outlook</span>`,
    );
    expect(buttons[3]?.inner).toContain(
      "<span>Connect another Outlook account</span>",
    );
  });

  it("draws the icon an option is given instead of its connection's", async () => {
    const icon = '<svg viewBox="0 0 1 1"><circle r="1"/></svg>';
    const { email } = setup(false, { outlook: { icon } });

    const page = await open(email, await email.authorize(grantOf("task-1")));
    const [gmail, outlook] = buttonsOf(page.body);

    expect(gmail?.inner).toContain(googleLogo);
    expect(outlook?.inner).toContain(
      `<span class="icon" aria-hidden="true">${icon}</span>`,
    );
    expect(outlook?.inner).not.toContain(microsoftLogo);
  });

  it("escapes the labels it shows", async () => {
    const connection = setup(false, {
      gmail: { label: `Gmail "<b>personal</b>"` },
    });
    await connectThrough(connection, grantOf("task-1"), "gmail");
    await connectThrough(connection, grantOf("task-2"), "outlook");

    const page = await open(
      connection.email,
      await connection.email.authorize(grantOf("task-3")),
    );

    expect(page.body).not.toContain("<b>");
    expect(page.body).toContain(
      '<span class="caption">Gmail &quot;&lt;b&gt;personal&lt;/b&gt;&quot;</span>',
    );
    expect(page.body).toContain(
      "<span>Connect another Gmail &quot;&lt;b&gt;personal&lt;/b&gt;&quot; account</span>",
    );
  });

  it("sends the human to the consent page of the option they pick", async () => {
    const { email } = setup();
    const chooser = await email.authorize(grantOf("task-1"));

    const redirect = await open(email, chooser, {
      option: "outlook",
      connect: "1",
    });

    expect(redirect.status).toBe(302);
    expect(new URL(redirect.headers?.location ?? "").origin).toBe(
      "https://login.microsoftonline.com",
    );
  });

  it("tells watchers the work is ready under its own provider, naming the option's", async () => {
    const connection = setup();
    const grant = grantOf("task-1");

    await connectThrough(connection, grant, "outlook");

    expect(connection.events.at(-1)).toEqual({
      type: "ready",
      provider: "email",
      via: "microsoft",
      grant,
      account: work,
    });
  });

  it("hands the work the option, account and token it uses", async () => {
    const connection = setup();
    const grant = grantOf("task-1");

    await connectThrough(connection, grant, "outlook");

    await expect(connection.email.credentials(grant)).resolves.toEqual({
      option: "outlook",
      account: work,
      token: "access-outlook",
    });
    await expect(connection.email.token(grant)).resolves.toBe("access-outlook");
  });

  it("reads the option and account of work the relay handed another's grants to, once the first is released", async () => {
    const connection = setup();
    const grant = grantOf("task-1");
    const subscription = { requester: "planner", id: "task-1:subscription" };
    await connectThrough(connection, grant, "outlook");

    connection.grants.book.handOver(grant, subscription);
    await connection.email.release(grant);

    await expect(connection.email.credentials(subscription)).resolves.toEqual({
      option: "outlook",
      account: work,
      token: "access-outlook",
    });
  });

  it("refuses credentials to work that isn't pinned to an account", async () => {
    const { email } = setup();

    await expect(email.credentials(grantOf("task-1"))).rejects.toBeInstanceOf(
      ConnectionRevokedError,
    );
  });

  it("pins work to the human's only account, whichever option holds it, without asking", async () => {
    const connection = setup();
    await connectThrough(connection, grantOf("task-1"), "gmail");

    await expect(
      connection.email.authorize(grantOf("task-2")),
    ).resolves.toBeUndefined();
    await expect(
      connection.email.credentials(grantOf("task-2")),
    ).resolves.toMatchObject({ option: "gmail", account: personal });
  });

  it("lists the accounts of every option for a human with several to choose from", async () => {
    const connection = setup();
    await connectThrough(connection, grantOf("task-1"), "gmail");
    await connectThrough(connection, grantOf("task-2"), "outlook");
    const grant = grantOf("task-3");

    const page = await open(
      connection.email,
      await connection.email.authorize(grant),
    );

    expect(page.body).toContain(personal.name);
    expect(page.body).toContain(work.name);
    await expect(connection.email.accounts(grant)).resolves.toEqual([
      { option: "gmail", account: personal, covers: true },
      { option: "outlook", account: work, covers: true },
    ]);
  });

  it("pins the work to the account the human picks from either option", async () => {
    const connection = setup();
    await connectThrough(connection, grantOf("task-1"), "gmail");
    await connectThrough(connection, grantOf("task-2"), "outlook");
    const grant = grantOf("task-3");
    const chooser = await connection.email.authorize(grant);

    await open(connection.email, chooser, {
      option: "outlook",
      account: work.id,
    });

    expect(connection.events.at(-1)).toEqual({
      type: "ready",
      provider: "email",
      via: "microsoft",
      grant,
      account: work,
    });
    await expect(connection.email.credentials(grant)).resolves.toMatchObject({
      option: "outlook",
    });
  });

  it("pins the work to the account the proposal names, through whichever option holds it", async () => {
    const connection = setup(true);
    await connectThrough(connection, grantOf("task-1"), "gmail");
    await connectThrough(connection, grantOf("task-2"), "outlook");

    await expect(
      connection.email.authorize(grantOf("task-3"), {
        input: { account: work.name },
      }),
    ).resolves.toBeUndefined();
    await expect(
      connection.email.credentials(grantOf("task-3")),
    ).resolves.toMatchObject({ option: "outlook", account: work });
  });

  describe("a proposal naming an option", () => {
    it("pins the work to the human's only account of the option", async () => {
      const connection = setup(true);
      await connectThrough(connection, grantOf("task-1"), "gmail");
      await connectThrough(connection, grantOf("task-2"), "outlook");

      await expect(
        connection.email.authorize(grantOf("task-3"), {
          input: { account: "Outlook" },
        }),
      ).resolves.toBeUndefined();
      await expect(
        connection.email.credentials(grantOf("task-3")),
      ).resolves.toMatchObject({ option: "outlook", account: work });
    });

    it("sends a human with no account of the option straight to its consent page", async () => {
      const connection = setup();
      await connectThrough(connection, grantOf("task-1"), "gmail");
      const grant = grantOf("task-2");

      const url = await connection.email.authorize(grant, {
        account: "outlook",
      });
      await receiveOAuthCallback(
        [connection.email, connection.gmail, connection.outlook],
        `/oauth/callback?code=code-1&state=${new URL(url ?? "").searchParams.get("state")}`,
      );

      expect(new URL(url ?? "").origin).toBe(
        "https://login.microsoftonline.com",
      );
      await expect(connection.email.credentials(grant)).resolves.toMatchObject({
        option: "outlook",
        account: work,
      });
    });

    it("narrows the chooser to the option for a human with several accounts of it", async () => {
      const connection = setup();
      await connectThrough(connection, grantOf("task-1"), "gmail");
      await connectGmailAccount(connection, grantOf("task-2"), secondGmail);
      await connectThrough(connection, grantOf("task-3"), "outlook");

      const page = await open(
        connection.email,
        await connection.email.authorize(grantOf("task-4"), {
          account: "gmail",
        }),
      );
      const buttons = buttonsOf(page.body);

      expect(page.body).toContain(
        "<h1>Choose the Gmail account this task uses</h1>",
      );
      expect(buttons.map(({ option }) => option)).toEqual([
        "gmail",
        "gmail",
        "gmail",
      ]);
      expect(page.body).toContain(personal.name);
      expect(page.body).toContain(secondGmail.name);
      expect(page.body).not.toContain(work.name);
      expect(buttons[2]?.inner).toContain(
        "<span>Connect another Gmail account</span>",
      );
    });

    it("prefers a connected account named like the option", async () => {
      const connection = setup();
      const named = { id: "outlook", name: "alice.outlook@gmail.com" };
      await connectThrough(connection, grantOf("task-1"), "outlook");
      await connectGmailAccount(connection, grantOf("task-2"), named);

      await expect(
        connection.email.authorize(grantOf("task-3"), { account: "outlook" }),
      ).resolves.toBeUndefined();
      await expect(
        connection.email.credentials(grantOf("task-3")),
      ).resolves.toMatchObject({ option: "gmail", account: named });
    });
  });

  describe("a proposal naming an address that isn't connected", () => {
    it("leads the chooser with connecting the address through each option", async () => {
      const connection = setup();
      await connectThrough(connection, grantOf("task-1"), "gmail");

      const page = await open(
        connection.email,
        await connection.email.authorize(grantOf("task-2"), {
          account: unconnected,
        }),
      );
      const buttons = buttonsOf(page.body);

      expect(buttons.map(({ option }) => option)).toEqual([
        "gmail",
        "outlook",
        "gmail",
      ]);
      expect(buttons[0]?.inner).toContain(
        `<span>Connect ${unconnected}</span><span class="caption">Gmail</span>`,
      );
      expect(buttons[1]?.inner).toContain(
        `<span>Connect ${unconnected}</span><span class="caption">Outlook</span>`,
      );
      expect(buttons[2]?.inner).toContain(`<span>${personal.name}</span>`);
    });

    it("suggests the address to the provider the human connects it through", async () => {
      const { email } = setup();
      const chooser = await email.authorize(grantOf("task-1"), {
        account: unconnected,
      });

      const redirect = await open(email, chooser, {
        option: "outlook",
        connect: "1",
      });

      expect(
        new URL(redirect.headers?.location ?? "").searchParams.get(
          "login_hint",
        ),
      ).toBe(unconnected);
    });
  });

  it("tells watchers an option's revocation under its own provider", async () => {
    const connection = setup();
    await connectThrough(connection, grantOf("task-1"), "outlook");

    await connection.email.revoke(principal, "outlook", work.id);

    expect(connection.events.at(-1)).toMatchObject({
      type: "revoked",
      provider: "email",
      holders: [{ requester: "planner", id: "task-1" }],
      account: work,
    });
  });

  it("leaves another connection's chooser links to that connection", async () => {
    const { email, gmail } = setup();
    const second = { id: "2", name: "alice.work@gmail.com" };
    const connectGmail = async (taskId: string, account?: string) => {
      const url = await gmail.authorize(grantOf(taskId), {
        ...(account && { account }),
      });
      const state = new URL(url ?? "").searchParams.get("state");
      await gmail.callback(`/oauth/callback?code=code-1&state=${state}`);
    };

    await connectGmail("task-1");
    fetch.mockImplementationOnce(async () =>
      Response.json({
        access_token: "access-gmail-2",
        refresh_token: "refresh-gmail-2",
        expires_in: 3600,
        scope: "https://www.googleapis.com/auth/gmail.modify",
        id_token: idTokenOf({ sub: second.id, email: second.name }),
      }),
    );
    await connectGmail("task-2", second.name);

    const chooser = await gmail.authorize(grantOf("task-3"));

    await expect(gmail.respond(chooser ?? "")).resolves.toMatchObject({
      status: 200,
    });
    await expect(email.respond(chooser ?? "")).resolves.toBeUndefined();
  });

  it.each([
    {
      reason: "a single option",
      providers: ["google"],
      error: "needs at least two options",
    },
    {
      reason: "two options with one provider",
      providers: ["google", "google"],
      error: "needs at least two options",
    },
    {
      reason: "an option sharing its provider",
      providers: ["google", "email"],
      error: "can't share its provider",
    },
  ])("refuses $reason", ({ providers, error }) => {
    const { gmail } = setup();
    const options = Object.fromEntries(
      providers.map((provider, index) => [
        `option-${index}`,
        { connection: { ...gmail, provider }, label: provider },
      ]),
    );

    expect(() =>
      anyOfConnections({ provider: "email", label: "email account", options }),
    ).toThrow(error);
  });

  it("refuses an option it can't run the chooser for", () => {
    const { gmail } = setup();

    expect(() =>
      anyOfConnections({
        provider: "email",
        label: "email account",
        options: {
          gmail: { connection: gmail, label: "Gmail" },
          other: {
            connection: { ...gmail, provider: "other" },
            label: "Other",
          },
        },
      }),
    ).toThrow("must come from oauthConnection() or a platform preset");
  });

  describe("on an agent", () => {
    it("advertises one connection under its own provider, listing each option's", async () => {
      const { requester } = await launchInbox();

      const [found] = await requester.find({ skill: "triage" });

      expect(found?.skills[0]?.connections).toEqual([
        {
          provider: "email",
          scopes: {},
          options: [
            {
              provider: "google",
              scopes: {
                default: ["https://www.googleapis.com/auth/gmail.modify"],
              },
            },
            { provider: "microsoft", scopes: { default: ["mail.readwrite"] } },
          ],
        },
      ]);
    });

    it("holds a task until the human picks an account, then hands it the option the account is on", async () => {
      const { email, gmail, outlook, requester, request } = await launchInbox();

      const task = await requester.propose("inbox", "Triage", {
        skill: "triage",
      });
      const [action] = (await request).actions;
      const redirect = await open(email, action?.url, {
        option: "outlook",
        connect: "1",
      });
      const state = new URL(redirect.headers?.location ?? "").searchParams.get(
        "state",
      );
      await receiveOAuthCallback(
        [email, gmail, outlook],
        `/oauth/callback?code=code-1&state=${state}`,
      );

      expect(action).toMatchObject({ kind: "oauth", provider: "email" });
      const [artifact] = await task.result();
      expect(artifact).toMatchObject({
        text: `outlook ${work.name} access-outlook`,
      });
    });

    it("refuses an option a skill also declares directly", async () => {
      const { email, gmail } = setup();

      await expect(
        launch({
          name: "inbox",
          network: new ScriptedRelay(),
          skills: [
            { name: "triage", description: "Triages", connections: [email] },
            { name: "send", description: "Sends", connections: [gmail] },
          ],
        }),
      ).rejects.toThrow("is an option of an any-of connection");
    });

    it("readies a task waiting on its own chooser once its human connects an account for another", async () => {
      const inbox = await launchInbox(
        new MemoryRelay({ humans: { alice: principal } }),
      );

      const [first, second] = await Promise.all([
        inbox.requester.propose("inbox", "Triage", { skill: "triage" }),
        inbox.requester.propose("inbox", "Triage again", { skill: "triage" }),
      ]);
      await vi.waitFor(() => expect(inbox.requests).toHaveLength(2));
      await choose(inbox, inbox.requests[0]?.actions[0]?.url, {
        option: "gmail",
        connect: "1",
      });

      const triaged = [
        expect.objectContaining({
          text: `gmail ${personal.name} access-gmail`,
        }),
      ];
      await expect(first.result()).resolves.toEqual(triaged);
      await expect(second.result()).resolves.toEqual(triaged);
    });

    it("leaves another human's task waiting on its chooser", async () => {
      const relay = new MemoryRelay({
        humans: { alice: principal, bob: unconnected },
      });
      const inbox = await launchInbox(relay);
      const waiting = Promise.withResolvers<void>();
      const bob = await launch({
        name: "bob",
        network: relay,
        onActionRequired: () => waiting.resolve(),
      });

      const theirs = await bob.propose("inbox", "Triage", { skill: "triage" });
      await waiting.promise;
      const mine = await inbox.requester.propose("inbox", "Triage", {
        skill: "triage",
      });
      await choose(inbox, (await inbox.request).actions[0]?.url, {
        option: "gmail",
        connect: "1",
      });
      await mine.result();
      await sleep(20);

      expect(mine.actions).toEqual([]);
      expect(theirs.actions).toEqual([
        expect.objectContaining({ provider: "email" }),
      ]);
    });
  });
});
