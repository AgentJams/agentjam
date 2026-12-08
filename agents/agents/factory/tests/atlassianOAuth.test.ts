import { useMemoryMongo } from "@agentjam/lib-testing";
import type { Agent } from "@agentjam/sdk";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { atlassianOAuth } from "../src/connections/constants.js";
import { database } from "../src/database/models.js";
import { connectFactory } from "./network.js";

const GRANT = {
  requester: "alice",
  id: "schedule-1",
  principal: "alice@example.com",
};

const SCOPES = "read:jira-work write:jira-work read:jira-user offline_access";

useMemoryMongo(database);

let factory: Agent;

beforeAll(async () => {
  factory = await connectFactory();
});

afterAll(async () => {
  await factory.close();
});

describe("Atlassian OAuth", () => {
  it("connects a requester's Atlassian account through Atlassian's 3LO endpoints", async () => {
    const authUrl = new URL((await atlassianOAuth.authorize(GRANT)) ?? "");

    expect(authUrl.origin + authUrl.pathname).toBe(
      "https://auth.atlassian.com/authorize",
    );

    expect(Object.fromEntries(authUrl.searchParams)).toMatchObject({
      audience: "api.atlassian.com",
      prompt: "consent",
      client_id: "atlassian-client-id",
      response_type: "code",
      scope: SCOPES,
    });

    expect(authUrl.searchParams.has("code_challenge")).toBe(false);

    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        access_token: "atlassian-access-1",
        refresh_token: "atlassian-refresh-1",
        expires_in: 3600,
        token_type: "Bearer",
        scope: SCOPES,
      }),
    );

    vi.stubGlobal("fetch", fetch);

    const callback = new URL(process.env.ATLASSIAN_REDIRECT_URI!);

    callback.searchParams.set("state", authUrl.searchParams.get("state")!);
    callback.searchParams.set("code", "code-1");

    await atlassianOAuth.callback(callback);

    const [tokenUrl] = fetch.mock.calls[0]!;

    expect(tokenUrl).toBe("https://auth.atlassian.com/oauth/token");

    await expect(atlassianOAuth.token(GRANT)).resolves.toBe(
      "atlassian-access-1",
    );
  });
});
