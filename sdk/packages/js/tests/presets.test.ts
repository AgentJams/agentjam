import {
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  vi,
} from "vitest";
import { choosableOf } from "../src/connections.js";
import type { OAuthConnection } from "../src/index.js";
import { AccessRequiredError, AgentJamError } from "../src/index.js";
import { receiveOAuthCallback } from "../src/oauthCallbacks.js";
import { atlassianConnection } from "../src/platforms/atlassian.js";
import { discordConnection } from "../src/platforms/discord.js";
import {
  githubAppConnection,
  githubConnection,
} from "../src/platforms/github.js";
import { googleConnection } from "../src/platforms/google.js";
import { microsoftConnection } from "../src/platforms/microsoft.js";
import { pagerdutyConnection } from "../src/platforms/pagerduty.js";
import { sentryConnection } from "../src/platforms/sentry.js";
import { slackConnection } from "../src/platforms/slack.js";
import { BoundGrants } from "./boundGrants.js";
import { idTokenOf } from "./helpers.js";

const client = {
  clientId: "client-id",
  clientSecret: "client-secret",
  redirectUri: "https://executor.example/oauth/callback",
};

const grant = { requester: "planner", id: "task-1", principal: "alice" };

let grants: BoundGrants;

beforeEach(() => {
  grants = new BoundGrants({ principal: grant.principal });
});

const authorizeUrlOf = async (connection: OAuthConnection) =>
  new URL((await grants.bind(connection).authorize(grant)) ?? "");

/** Connects `connection` through its consent page, which the test's fetch answers. */
const connect = async (connection: OAuthConnection) => {
  const url = await authorizeUrlOf(connection);
  await connection.callback(
    `/oauth/callback?code=code-1&state=${url.searchParams.get("state")}`,
  );
};

describe("connection presets", () => {
  const fetch = vi.fn<typeof globalThis.fetch>();

  beforeEach(() => {
    fetch.mockReset();
    fetch.mockImplementation(async () =>
      Response.json({
        ok: true,
        access_token: "token-1",
        scope: "read",
        id: "1234",
        team: { id: "T1" },
        guild: { id: "G1" },
        id_token: idTokenOf({ sub: "1234", tid: "tenant-1", oid: "user-1" }),
      }),
    );
    vi.stubGlobal("fetch", fetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    {
      provider: "google",
      label: "Google",
      logo: '<path fill="#4285F4"',
      connection: googleConnection({
        scopes: ["read"],
        ...client,
      }),
      authorize: "https://accounts.google.com/o/oauth2/v2/auth",
      token: "https://oauth2.googleapis.com/token",
    },
    {
      provider: "microsoft",
      label: "Microsoft",
      logo: '<path fill="#F25022"',
      connection: microsoftConnection({
        scopes: ["read"],
        ...client,
      }),
      authorize:
        "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
      token: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
    },
    {
      provider: "github",
      label: "GitHub",
      logo: '<path fill="currentColor" d="M12 .297',
      connection: githubConnection({
        scopes: ["read"],
        ...client,
      }),
      authorize: "https://github.com/login/oauth/authorize",
      token: "https://github.com/login/oauth/access_token",
    },
    {
      provider: "github-app",
      label: "GitHub",
      logo: '<path fill="currentColor" d="M12 .297',
      connection: githubAppConnection({
        slug: "triager",
        ...client,
      }),
      authorize: "https://github.com/apps/triager/installations/new",
      token: "https://github.com/login/oauth/access_token",
    },
    {
      provider: "slack",
      label: "Slack",
      logo: '<path fill="#E01E5A"',
      connection: slackConnection({
        scopes: { bot: ["read"] },
        ...client,
      }),
      authorize: "https://slack.com/oauth/v2/authorize",
      token: "https://slack.com/api/oauth.v2.access",
    },
    {
      provider: "sentry",
      label: "Sentry",
      logo: '<path fill="currentColor" d="M13.91 2.505',
      connection: sentryConnection({
        scopes: ["read"],
        ...client,
      }),
      authorize: "https://sentry.io/oauth/authorize/",
      token: "https://sentry.io/oauth/token/",
    },
    {
      provider: "discord",
      label: "Discord",
      logo: '<path fill="#5865F2"',
      connection: discordConnection({ ...client }),
      authorize: "https://discord.com/oauth2/authorize",
      token: "https://discord.com/api/oauth2/token",
    },
    {
      provider: "pagerduty",
      label: "PagerDuty",
      logo: '<path fill="#06AC38"',
      connection: pagerdutyConnection({
        scopes: ["read"],
        ...client,
      }),
      authorize: "https://identity.pagerduty.com/oauth/authorize",
      token: "https://identity.pagerduty.com/oauth/token",
    },
    {
      provider: "atlassian",
      label: "Atlassian",
      logo: '<path fill="#0052CC"',
      connection: atlassianConnection({
        scopes: ["read"],
        ...client,
      }),
      authorize: "https://auth.atlassian.com/authorize",
      token: "https://auth.atlassian.com/oauth/token",
    },
  ])(
    "runs the $provider flow through its endpoints, naming it $label beside its logo",
    async ({ provider, label, logo, connection, authorize, token }) => {
      const url = await authorizeUrlOf(connection);
      const page = await receiveOAuthCallback(
        [connection],
        `/oauth/callback?code=code-1&state=${url.searchParams.get("state")}`,
      );

      expect(page.body).toContain(`Your ${label} account is connected`);
      expect(choosableOf(connection)).toMatchObject({
        label,
        icon: expect.stringContaining(logo),
      });
      expect(connection.provider).toBe(provider);
      expect(url.origin + url.pathname).toBe(authorize);
      expect(fetch.mock.calls[0]![0]).toBe(token);
      await expect(connection.token(grant)).resolves.toBe("token-1");
    },
  );

  it("names Slack's bot and user tokens, and the default token of the others", () => {
    expectTypeOf(slackConnection({ scopes: {}, ...client })).toEqualTypeOf<
      OAuthConnection<"bot" | "user">
    >();
    expectTypeOf(
      githubAppConnection({ slug: "triager", ...client }),
    ).toEqualTypeOf<OAuthConnection<"default">>();
    expectTypeOf(sentryConnection({ scopes: [], ...client })).toEqualTypeOf<
      OAuthConnection<"default">
    >();
    expectTypeOf(microsoftConnection({ scopes: [], ...client })).toEqualTypeOf<
      OAuthConnection<"default">
    >();
    expectTypeOf(discordConnection({ ...client })).toEqualTypeOf<
      OAuthConnection<"default">
    >();
  });

  it("asks PagerDuty for the skill's scopes with PKCE", async () => {
    const url = await authorizeUrlOf(
      pagerdutyConnection({
        scopes: ["incidents.read"],
        ...client,
      }),
    );

    expect(url.searchParams.get("scope")).toBe("incidents.read");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  });

  it("asks Atlassian for consent to its API without PKCE", async () => {
    const url = await authorizeUrlOf(
      atlassianConnection({
        scopes: ["read:jira-work", "offline_access"],
        ...client,
      }),
    );

    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      audience: "api.atlassian.com",
      prompt: "consent",
      scope: "read:jira-work offline_access",
    });
    expect(url.searchParams.has("code_challenge")).toBe(false);
  });

  it("requests only the Slack tokens given scopes", async () => {
    const connection = slackConnection({
      scopes: { user: ["search:read"] },
      ...client,
    });

    const url = await authorizeUrlOf(connection);

    expect(url.searchParams.get("scope")).toBe("");
    expect(url.searchParams.get("user_scope")).toBe("search:read");
  });
});

describe("the microsoft preset", () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const mailScope = "Mail.ReadWrite";
  const work = { tid: "tenant-1", oid: "user-1", name: "alice@contoso.com" };

  const setup = (tenant?: string) =>
    microsoftConnection({
      scopes: [mailScope],
      ...client,
      ...(tenant !== undefined && { tenant }),
    });

  beforeEach(() => {
    fetch.mockReset();
    fetch.mockResolvedValue(
      Response.json({
        access_token: "graph-token",
        refresh_token: "refresh-1",
        expires_in: 3600,
        scope: `https://graph.microsoft.com/${mailScope} https://graph.microsoft.com/User.Read`,
        id_token: idTokenOf({
          tid: work.tid,
          oid: work.oid,
          preferred_username: work.name,
        }),
      }),
    );
    vi.stubGlobal("fetch", fetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("asks for a refresh token and the human's identity besides the skill's scopes, with PKCE", async () => {
    const url = await authorizeUrlOf(setup());

    expect(url.searchParams.get("scope")).toBe(
      "mail.readwrite openid email offline_access",
    );
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  });

  it("signs the human in through the tenant it is given", async () => {
    const url = await authorizeUrlOf(setup("organizations"));

    expect(url.pathname).toBe("/organizations/oauth2/v2.0/authorize");
  });

  it("names the account by its directory and object id and its sign-in address", async () => {
    const connection = setup();

    await connect(connection);

    await expect(connection.account(grant)).resolves.toEqual({
      id: `${work.tid}.${work.oid}`,
      name: work.name,
    });
    await expect(connection.token(grant)).resolves.toBe("graph-token");
  });

  it("counts a scope Microsoft grants under its full Graph name, without listing the OpenID scopes, as granted", async () => {
    const connection = setup();

    await connect(connection);

    await expect(connection.accounts(grant)).resolves.toEqual([
      {
        account: { id: `${work.tid}.${work.oid}`, name: work.name },
        covers: true,
      },
    ]);
  });

  it("lets the human pick the account a link for a particular one connects", async () => {
    const connection = setup();
    await connect(connection);

    const url = new URL(
      (await connection.authorize(
        { ...grant, id: "task-2" },
        { account: "bob@contoso.com" },
      )) ?? "",
    );

    expect(url.searchParams.get("prompt")).toBe("select_account");
    expect(url.searchParams.get("login_hint")).toBe("bob@contoso.com");
  });

  it("counts a scope requested in another case or by its full Graph name as granted", async () => {
    const connection = microsoftConnection({
      scopes: ["mail.readwrite", "https://graph.microsoft.com/USER.READ"],
      ...client,
    });

    await connect(connection);

    expect(connection.scopes).toEqual({
      default: ["mail.readwrite", "user.read"],
    });
    await expect(connection.accounts(grant)).resolves.toEqual([
      expect.objectContaining({ covers: true }),
    ]);
  });

  it("counts a scope a wider granted one implies as granted", async () => {
    const connection = microsoftConnection({
      scopes: ["Mail.Read", "User.Read"],
      ...client,
    });

    await connect(connection);

    await expect(connection.accounts(grant)).resolves.toEqual([
      expect.objectContaining({ covers: true }),
    ]);
  });

  it("asks the human to connect again once Microsoft needs them to sign in again", async () => {
    const connection = setup();
    fetch.mockResolvedValueOnce(
      Response.json({
        access_token: "graph-token",
        refresh_token: "refresh-1",
        expires_in: 0,
        scope: mailScope,
        id_token: idTokenOf({ tid: work.tid, oid: work.oid }),
      }),
    );
    fetch.mockResolvedValueOnce(
      Response.json({ error: "interaction_required" }, { status: 400 }),
    );
    await connect(connection);

    await expect(connection.token(grant)).rejects.toBeInstanceOf(
      AccessRequiredError,
    );
    expect(grants.lost).toHaveLength(1);
  });

  it("refuses a .default scope, whose grant it can't check", () => {
    expect(() =>
      microsoftConnection({
        scopes: ["https://graph.microsoft.com/.default"],
        ...client,
      }),
    ).toThrow(AgentJamError);
  });

  it("forgets a revoked grant without asking Microsoft, which has no revocation endpoint", async () => {
    const connection = setup();
    await connect(connection);

    await connection.revoke(grant.principal);

    expect(fetch).toHaveBeenCalledOnce();
    await expect(connection.accounts(grant)).resolves.toEqual([]);
  });
});

describe("preset client settings", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reads the client settings left out from the platform's environment variables", async () => {
    vi.stubEnv("GITHUB_APP_CLIENT_ID", "env-id");
    vi.stubEnv("GITHUB_APP_CLIENT_SECRET", "env-secret");
    vi.stubEnv("GITHUB_APP_REDIRECT_URI", "https://env.example/callback");

    const connection = githubAppConnection({
      slug: "triager",
    });
    const url = await authorizeUrlOf(connection);

    expect(url.searchParams.get("client_id")).toBe("env-id");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://env.example/callback",
    );
  });

  it("prefers the settings passed over the environment", async () => {
    vi.stubEnv("GOOGLE_CLIENT_ID", "env-id");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "env-secret");
    vi.stubEnv("GOOGLE_REDIRECT_URI", "https://env.example/callback");

    const connection = googleConnection({
      scopes: ["read"],
      clientId: "client-id",
    });
    const url = await authorizeUrlOf(connection);

    expect(url.searchParams.get("client_id")).toBe("client-id");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://env.example/callback",
    );
  });

  it("needs each client setting passed or set in the environment", () => {
    vi.stubEnv("SENTRY_CLIENT_ID", "env-id");
    vi.stubEnv("SENTRY_CLIENT_SECRET", undefined);

    expect(() =>
      sentryConnection({
        scopes: [],
        redirectUri: client.redirectUri,
      }),
    ).toThrow(
      "The sentry connection needs a clientSecret option or the SENTRY_CLIENT_SECRET environment variable",
    );
  });
});
