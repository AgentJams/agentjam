import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OAuthConnection, Skill } from "../src/index.js";
import { MemoryRelay, oauthConnection } from "../src/index.js";
import { receiveOAuthCallback } from "../src/oauthCallbacks.js";
import { githubConnection } from "../src/platforms/github.js";
import { googleConnection } from "../src/platforms/google.js";
import { BoundGrants } from "./boundGrants.js";
import { launch } from "./helpers.js";

const gmail = "https://www.googleapis.com/auth/gmail.readonly";

const grant = { requester: "alice", id: "task-1", principal: "alice" };

const settings = {
  clientId: "client-id",
  clientSecret: "client-secret",
  redirectUri: "https://executor.example/oauth/callback",
};

/** A connection to a standard provider that isn't a platform preset, named `label` if given. */
const constructNotesConnection = (label?: string) =>
  oauthConnection({
    provider: "notes",
    scopes: [gmail],
    endpoints: {
      authorize: "https://notes.example/authorize",
      token: "https://notes.example/token",
    },
    ...settings,
    ...(label && { label }),
  });

const skillOf = (name: string, connections: OAuthConnection[]): Skill => ({
  name,
  description: `The ${name} skill`,
  connections,
});

const launchWith = (skills: Skill[]) =>
  launch({ name: "inbox", network: new MemoryRelay(), skills });

let grants: BoundGrants;

/** The callback the provider redirects the human to once they consent on the connection's link, which `grants` holds. */
const consentTo = async (
  connection: OAuthConnection,
  query = "code=code-1",
) => {
  const url = new URL((await grants.bind(connection).authorize(grant)) ?? "");

  return `/oauth/callback?${query}&state=${url.searchParams.get("state")}`;
};

describe("agent.receiveOAuth", () => {
  const fetch = vi.fn<typeof globalThis.fetch>();

  beforeEach(() => {
    grants = new BoundGrants({ principal: grant.principal });
    fetch.mockReset();
    fetch.mockImplementation(async (input) =>
      new URL(input instanceof Request ? input.url : input).host ===
      "github.com"
        ? Response.json({ access_token: "gho_1", scope: "repo" })
        : Response.json({ access_token: "ya29.1", scope: gmail }),
    );
    vi.stubGlobal("fetch", fetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("routes each callback to the connection that started it, though they share a redirect URI", async () => {
    const google = googleConnection({ scopes: [gmail], ...settings });
    const github = githubConnection({ scopes: ["repo"], ...settings });
    const agent = await launchWith([skillOf("inbox", [google, github])]);
    const callbacks = [await consentTo(google), await consentTo(github)];

    const answers = [
      await agent.receiveOAuth(callbacks[1]!),
      await agent.receiveOAuth(callbacks[0]!),
    ];

    expect(answers.map(({ status }) => status)).toEqual([200, 200]);
    expect(answers[0]).toMatchObject({
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
        "x-frame-options": "DENY",
      },
    });
    expect(answers[0]!.body).toContain(
      "<h1>You&#39;re all set</h1><p>Your GitHub account is connected, so you can close this tab.</p>",
    );
    expect(answers[1]!.body).toContain("Your Google account is connected");
    await expect(github.token(grant)).resolves.toBe("gho_1");
    await expect(google.token(grant)).resolves.toBe("ya29.1");
  });

  it("leaves another provider's pending authorization for it", async () => {
    const google = googleConnection({ scopes: [gmail], ...settings });
    const github = githubConnection({ scopes: ["repo"], ...settings });
    grants.bind(google);
    const callback = await consentTo(github);

    await expect(google.callback(callback)).rejects.toThrow(
      "The OAuth callback answers no pending authorization",
    );
    await github.callback(callback);

    expect(fetch).toHaveBeenCalledOnce();
    await expect(github.token(grant)).resolves.toBe("gho_1");
  });

  it("tries each connection of the provider when several skills have one", async () => {
    const first = googleConnection({
      scopes: [gmail],
      ...settings,
    });
    const second = googleConnection({
      scopes: [gmail],
      ...settings,
    });
    const agent = await launchWith([
      skillOf("inbox", [first]),
      skillOf("calendar", [second]),
    ]);

    const answer = await agent.receiveOAuth(await consentTo(second));

    expect(answer.status).toBe(200);
    await expect(second.token(grant)).resolves.toBe("ya29.1");
  });

  it("answers a second callback at a completed link with a page saying the account is already connected", async () => {
    const first = googleConnection({
      scopes: [gmail],
      ...settings,
    });
    const second = googleConnection({
      scopes: [gmail],
      ...settings,
    });
    const agent = await launchWith([
      skillOf("inbox", [first]),
      skillOf("calendar", [second]),
    ]);
    const callback = await consentTo(second);
    await agent.receiveOAuth(callback);
    fetch.mockClear();

    const answer = await agent.receiveOAuth(callback);

    expect(answer.status).toBe(200);
    expect(answer.body).toContain(
      "<h1>You&#39;re all set</h1><p>Your Google account is already connected, so you can close this tab.</p>",
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("takes the callback as a web Request", async () => {
    const google = googleConnection({
      scopes: [gmail],
      ...settings,
    });
    const agent = await launchWith([skillOf("inbox", [google])]);
    const callback = await consentTo(google);

    const answer = await agent.receiveOAuth(
      new Request(new URL(callback, "https://executor.example")),
    );

    expect(answer.status).toBe(200);
  });

  it.each([
    "/oauth/callback?code=code-1&state=google.unknown",
    "/oauth/callback?code=code-1&state=dropbox.unknown",
    "/oauth/callback?code=code-1",
  ])(
    "answers a callback no pending authorization started with a 400 page",
    async (callback) => {
      const google = googleConnection({
        scopes: [gmail],
        ...settings,
      });
      const agent = await launchWith([skillOf("inbox", [google])]);

      const answer = await agent.receiveOAuth(callback);

      expect(answer.status).toBe(400);
      expect(answer.body).toContain(
        "<h1>Couldn&#39;t connect your account</h1>",
      );
      expect(answer.body).toContain("answers no pending authorization");
      expect(answer.body).not.toContain('class="button"');
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("answers denied consent with a 400 page naming the denial", async () => {
    const google = googleConnection({
      scopes: [gmail],
      ...settings,
    });
    const agent = await launchWith([skillOf("inbox", [google])]);
    const callback = await consentTo(google, "error=%3Cb%3Edenied%3C%2Fb%3E");

    const answer = await agent.receiveOAuth(callback);

    expect(answer.status).toBe(400);
    expect(answer.body).toContain(
      "The human denied access (&lt;b&gt;denied&lt;/b&gt;)",
    );
    expect(answer.body).not.toContain("<b>");
  });

  it("answers a failed code exchange with a 400 page linking to where the human tries again", async () => {
    const google = googleConnection({
      scopes: [gmail],
      ...settings,
    });
    const agent = await launchWith([skillOf("inbox", [google])]);
    const callback = await consentTo(google);
    fetch.mockResolvedValueOnce(
      Response.json({ error: "server_error" }, { status: 500 }),
    );

    const answer = await agent.receiveOAuth(callback);
    const retry = new URL((await google.authorize(grant)) ?? "");

    expect(answer.status).toBe(400);
    expect(answer.body).toContain(
      "Connecting the google account failed: The provider refused the token request: server_error",
    );
    expect(answer.body).toContain(
      `<a class="button" href="${retry.toString().replaceAll("&", "&amp;")}">Try again</a>`,
    );
  });

  it.each([
    { label: "Notes <Beta>", named: "Notes &lt;Beta&gt;" },
    { label: undefined, named: "notes" },
  ])(
    "names a connection by the label it's given, else by its provider",
    async ({ label, named }) => {
      const notes = constructNotesConnection(label);

      const answer = await receiveOAuthCallback(
        [notes],
        await consentTo(notes),
      );

      expect(answer.body).toContain(`Your ${named} account is connected`);
    },
  );
});
