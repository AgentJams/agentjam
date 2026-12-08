import { useMemoryMongo } from "@agentjam/lib-testing";
import type { Agent, OAuthConnection } from "@agentjam/sdk";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { pagerDutyOAuth, sentryOAuth } from "../src/connections/constants.js";
import { database } from "../src/database/models.js";
import { connectFactory } from "./network.js";

const GRANT = {
  requester: "alice",
  id: "schedule-1",
  principal: "alice@example.com",
};

const connectAccount = async (
  connection: OAuthConnection,
  redirectUri: string,
  scopes: string,
) => {
  const authUrl = new URL((await connection.authorize(GRANT)) ?? "");

  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({
      access_token: `${connection.provider}-access-1`,
      refresh_token: `${connection.provider}-refresh-1`,
      expires_in: 3600,
      token_type: "Bearer",
      scope: scopes,
    }),
  );

  vi.stubGlobal("fetch", fetch);

  const callback = new URL(redirectUri);

  callback.searchParams.set("state", authUrl.searchParams.get("state")!);
  callback.searchParams.set("code", "code-1");

  await connection.callback(callback);

  const [tokenUrl, init] = fetch.mock.calls[0]!;

  return {
    authUrl,
    tokenUrl,
    tokenBody: typeof init?.body === "string" ? init.body : "",
  };
};

useMemoryMongo(database);

let factory: Agent;

beforeAll(async () => {
  factory = await connectFactory();
});

afterAll(async () => {
  await factory.close();
});

describe("Sentry OAuth", () => {
  it("connects a requester's Sentry account with PKCE", async () => {
    const scopes = "event:read project:read org:read";

    const { authUrl, tokenUrl, tokenBody } = await connectAccount(
      sentryOAuth,
      process.env.SENTRY_REDIRECT_URI!,
      scopes,
    );

    expect(authUrl.origin + authUrl.pathname).toBe(
      "https://sentry.io/oauth/authorize/",
    );

    expect(Object.fromEntries(authUrl.searchParams)).toMatchObject({
      client_id: "sentry-client-id",
      response_type: "code",
      scope: scopes,
      code_challenge_method: "S256",
    });

    expect(tokenUrl).toBe("https://sentry.io/oauth/token/");
    expect(tokenBody).toContain("code_verifier=");
    await expect(sentryOAuth.token(GRANT)).resolves.toBe("sentry-access-1");
  });
});

describe("PagerDuty OAuth", () => {
  it("connects a requester's PagerDuty account with PKCE and the webhook subscription scopes", async () => {
    const scopes =
      "incidents.read services.read webhook_subscriptions.read webhook_subscriptions.write";

    const { authUrl, tokenUrl, tokenBody } = await connectAccount(
      pagerDutyOAuth,
      process.env.PAGERDUTY_REDIRECT_URI!,
      scopes,
    );

    expect(authUrl.origin + authUrl.pathname).toBe(
      "https://identity.pagerduty.com/oauth/authorize",
    );

    expect(Object.fromEntries(authUrl.searchParams)).toMatchObject({
      client_id: "pagerduty-client-id",
      response_type: "code",
      scope: scopes,
      code_challenge_method: "S256",
    });

    expect(tokenUrl).toBe("https://identity.pagerduty.com/oauth/token");
    expect(tokenBody).toContain("code_verifier=");

    await expect(pagerDutyOAuth.token(GRANT)).resolves.toBe(
      "pagerduty-access-1",
    );
  });
});
