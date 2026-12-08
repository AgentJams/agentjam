import { useMemoryMongo } from "@agentjam/lib-testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { githubOAuth } from "../src/connections/constants.js";
import { database } from "../src/database/models.js";
import { connectSecurity, createMockModels } from "./fakes.js";

const GRANT = {
  requester: "alice",
  id: "schedule-1",
  principal: "alice@example.com",
};

useMemoryMongo(database);

let close: () => Promise<unknown>;

beforeAll(async () => {
  ({ close } = await connectSecurity(
    createMockModels(() => ({ requiresLogin: false, reason: "Public." }))
      .modelFor,
  ));
});

afterAll(async () => {
  await close();
});

describe("GitHub OAuth", () => {
  it("connects a requester's GitHub account and keeps its grant with AgentJam", async () => {
    const authUrl = new URL((await githubOAuth.authorize(GRANT)) ?? "");

    expect(authUrl.origin + authUrl.pathname).toBe(
      "https://github.com/login/oauth/authorize",
    );

    expect(authUrl.searchParams.get("client_id")).toBe("client-id");
    expect(authUrl.searchParams.get("scope")).toBe("repo");

    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        access_token: "gho_1",
        token_type: "bearer",
        scope: "repo,read:org",
      }),
    );

    vi.stubGlobal("fetch", fetch);

    const callback = new URL(process.env.GITHUB_REDIRECT_URI!);

    callback.searchParams.set("state", authUrl.searchParams.get("state")!);
    callback.searchParams.set("code", "code-1");

    await githubOAuth.callback(callback);

    const [tokenUrl, init] = fetch.mock.calls[0]!;

    expect(tokenUrl).toBe("https://github.com/login/oauth/access_token");
    expect(new Headers(init?.headers).get("accept")).toBe("application/json");
    await expect(githubOAuth.token(GRANT)).resolves.toBe("gho_1");
  });
});
