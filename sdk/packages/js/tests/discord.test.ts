import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CredentialSource,
  OAuthConnection,
  TriggerContext,
  TriggerSchedule,
} from "../src/index.js";
import { AgentJamError, ConnectionRevokedError } from "../src/index.js";
import type { DiscordConnectionOptions } from "../src/platforms/discord.js";
import {
  discordConnection,
  discordProfile,
  discordTriggers,
} from "../src/platforms/discord.js";
import { BoundGrants } from "./boundGrants.js";
import { bodyText } from "./helpers.js";

const tokenUrl = "https://discord.com/api/oauth2/token";

const revokeUrl = "https://discord.com/api/oauth2/token/revoke";

const userUrl = "https://discord.com/api/v10/users/@me";

const grant = { requester: "alice", id: "t1", principal: "alice@acme.com" };

const issued = (overrides: Record<string, unknown> = {}) =>
  Response.json({
    token_type: "Bearer",
    access_token: "discord-1",
    refresh_token: "refresh-1",
    expires_in: 604_800,
    scope: "identify bot guilds",
    guild: { id: "G1", name: "Acme" },
    ...overrides,
  });

const answer =
  (token: () => Response) => async (url: string | URL | Request) => {
    if (url === userUrl) return Response.json({ id: "U1", username: "alice" });
    if (url === revokeUrl) return new Response(null, { status: 200 });

    return token();
  };

const formOf = (init: RequestInit | undefined) =>
  Object.fromEntries(new URLSearchParams(bodyText(init)));

const client = { clientId: "client-id", clientSecret: "client-secret" };

const bind = (connection: OAuthConnection) =>
  new BoundGrants({ principal: grant.principal }).bind(connection);

const setup = (options: DiscordConnectionOptions = {}) =>
  bind(
    discordConnection({
      permissions: "2048",
      ...client,
      redirectUri: "https://helper.example/oauth/discord",
      ...options,
    }),
  );

const authorizeUrlOf = async (connection: OAuthConnection) =>
  new URL((await connection.authorize(grant)) ?? "");

const connect = async (connection: OAuthConnection) => {
  const state = (await authorizeUrlOf(connection)).searchParams.get("state");

  return connection.callback(
    `/oauth/discord?code=code-1&state=${state}&guild_id=G1&permissions=2048`,
  );
};

describe("discordConnection", () => {
  const fetch = vi.fn<typeof globalThis.fetch>();

  beforeEach(() => {
    fetch.mockReset();
    fetch.mockImplementation(answer(() => issued()));
    vi.stubGlobal("fetch", fetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("asks to add the bot to a server with its permissions and identify the human, without PKCE", async () => {
    const url = await authorizeUrlOf(setup({ scopes: ["guilds"] }));

    expect(url.origin + url.pathname).toBe(
      "https://discord.com/oauth2/authorize",
    );
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      scope: "bot identify guilds",
      permissions: "2048",
      integration_type: "0",
      response_type: "code",
    });
    expect(url.searchParams.has("code_challenge")).toBe(false);
  });

  it("asks for a bot without permissions or user scopes by default", async () => {
    vi.stubEnv("DISCORD_CLIENT_ID", "env-id");
    vi.stubEnv("DISCORD_CLIENT_SECRET", "env-secret");
    vi.stubEnv("DISCORD_REDIRECT_URI", "https://env.example/callback");

    const url = await authorizeUrlOf(bind(discordConnection()));

    expect(url.searchParams.get("permissions")).toBe("0");
    expect(url.searchParams.get("scope")).toBe("bot identify");
  });

  it("reads the server as the account, with the human who added the bot as its subject", async () => {
    const connection = setup();

    await connect(connection);

    const [, userInit] = fetch.mock.calls[1]!;
    await expect(connection.account(grant)).resolves.toEqual({
      id: "G1",
      name: "Acme",
      subject: "U1",
    });
    await expect(connection.token(grant)).resolves.toBe("discord-1");
    expect(fetch.mock.calls[0]![0]).toBe(tokenUrl);
    expect(new Headers(userInit?.headers).get("authorization")).toBe(
      "Bearer discord-1",
    );
  });

  it("refuses a consent that added the bot to no server", async () => {
    fetch.mockImplementation(answer(() => issued({ guild: undefined })));

    await expect(connect(setup())).rejects.toThrow(
      "Discord's token response names no server, so the bot wasn't added to one",
    );
  });

  it("revokes the grant with the client's Basic credentials", async () => {
    const connection = setup();
    await connect(connection);

    await connection.revoke(grant.principal);

    const [url, init] = fetch.mock.calls[2]!;
    expect(url).toBe(revokeUrl);
    expect(new Headers(init?.headers).get("authorization")).toBe(
      `Basic ${Buffer.from("client-id:client-secret").toString("base64")}`,
    );
    expect(formOf(init)).toEqual({ token: "refresh-1" });
    await expect(connection.token(grant)).rejects.toBeInstanceOf(
      ConnectionRevokedError,
    );
  });

  it("refuses a revocation Discord doesn't accept", async () => {
    fetch.mockResolvedValue(new Response(null, { status: 401 }));

    await expect(
      discordProfile.revokeTokens(
        { accessToken: "discord-1", refreshToken: "refresh-1" },
        client,
      ),
    ).rejects.toThrow("Discord refused to revoke the grant (status 401)");
  });

  it("ends every grant of a server the bot was removed from", async () => {
    const connection = setup();
    await connect(connection);

    await connection.revokeAccount({ id: "G1", reason: "Removed" });

    await expect(connection.token(grant)).rejects.toBeInstanceOf(
      ConnectionRevokedError,
    );
  });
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

describe("discordTriggers", () => {
  const server: CredentialSource = {
    provider: "discord",
    scopes: { default: ["identify"] },
    authorize: async () => undefined,
    token: async () => "discord-1",
    release: async () => {},
    watch: () => () => {},
  };
  const triggers = discordTriggers(server);

  const contextOf = (account?: {
    id: string;
    subject?: string;
  }): TriggerContext => ({
    fire: async () => {},
    credentials: (async (_connection: CredentialSource) =>
      "discord-1") as TriggerContext["credentials"],
    account: async (connection) =>
      connection === server ? account : undefined,
    connectionFetch: () => fetch,
    connectionConfig: async () => ({}),
  });

  it.each([
    ["message", { channel: "C9" }, ["discord:G1:message:C9"]],
    ["message", {}, ["discord:G1:message"]],
    ["mention", { channel: "C9" }, ["discord:G1:mention:C9"]],
    ["mention", {}, ["discord:G1:mention"]],
    ["directMessage", {}, ["discord:@me:directMessage:U1"]],
    [
      "command",
      { name: "standup" },
      ["discord:G1:command:standup", "discord:@me:command:standup:U1"],
    ],
    [
      "component",
      { customId: "approve" },
      ["discord:G1:component:approve", "discord:@me:component:approve:U1"],
    ],
    [
      "modal",
      { customId: "feedback" },
      ["discord:G1:modal:feedback", "discord:@me:modal:feedback:U1"],
    ],
    [
      "message_reaction_add",
      { channel: "C9" },
      ["discord:G1:message_reaction_add:C9"],
    ],
    ["message_reaction_add", {}, ["discord:G1:message_reaction_add"]],
    ["guild_member_add", {}, ["discord:G1:guild_member_add"]],
  ] as const)(
    "subscribe a %s schedule configured %o to %o",
    async (name, config, eventKeys) => {
      await expect(
        triggers[name].onScheduleActive(
          scheduleOf(config),
          contextOf({ id: "G1", subject: "U1" }),
        ),
      ).resolves.toEqual({ eventKeys });
    },
  );

  it("subscribe a command schedule of a server that names no human to its server's command only", async () => {
    await expect(
      triggers.command.onScheduleActive(
        scheduleOf({ name: "standup" }),
        contextOf({ id: "G1" }),
      ),
    ).resolves.toEqual({ eventKeys: ["discord:G1:command:standup"] });
  });

  it.each([
    ["message", scheduleOf(), contextOf(), "has no Discord server connected"],
    ["directMessage", scheduleOf(), contextOf({ id: "G1" }), "names no human"],
    [
      "command",
      scheduleOf(),
      contextOf({ id: "G1", subject: "U1" }),
      "names no slash command",
    ],
    [
      "component",
      scheduleOf(),
      contextOf({ id: "G1" }),
      "names no component, so set `customId`",
    ],
    [
      "message_reaction_add",
      scheduleOf(),
      contextOf(),
      "has no Discord server connected",
    ],
  ] as const)(
    "refuse a %s schedule missing what it watches",
    async (name, schedule, context, message) => {
      const activation = triggers[name].onScheduleActive(schedule, context);

      await expect(activation).rejects.toBeInstanceOf(AgentJamError);
      await expect(activation).rejects.toThrow(message);
    },
  );
});
