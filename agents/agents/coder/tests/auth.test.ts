import { MemoryOAuthRelay, useMemoryMongo } from "@agentjam/lib-testing";
import { create, type Agent } from "@agentjam/sdk";
import { once } from "node:events";
import type { AddressInfo, Server } from "node:net";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { AGENT_NAME } from "../src/agent/constants.js";
import { AgentServices } from "../src/agent/services.js";
import { serveGitHubPages } from "../src/auth/services.js";
import { githubOAuth } from "../src/connections/constants.js";
import { database } from "../src/database/models.js";

const GRANT = {
  requester: "alice",
  id: "task-1",
  principal: "alice@example.com",
};

useMemoryMongo(database);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("githubOAuth", () => {
  let coder: Agent;

  beforeAll(async () => {
    const handle = await create({
      name: AGENT_NAME,
      network: new MemoryOAuthRelay(),
      ...AgentServices.profile(),
    });

    coder = await handle.connect(AgentServices.connection());
  });

  afterAll(async () => {
    await coder.close();
  });

  it("links to the app's installation page and connects from the installation's callback", async () => {
    const authUrl = new URL((await githubOAuth.authorize(GRANT)) ?? "");

    expect(authUrl.origin + authUrl.pathname).toBe(
      "https://github.com/apps/agentjam-coder/installations/new",
    );

    expect(authUrl.searchParams.get("state")).toBeTruthy();
    expect(authUrl.searchParams.has("code_challenge")).toBe(false);

    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ access_token: "ghu_1", token_type: "bearer" }),
    );

    vi.stubGlobal("fetch", fetch);

    const callback = new URL(process.env.GITHUB_APP_REDIRECT_URI!);

    callback.searchParams.set("state", authUrl.searchParams.get("state")!);
    callback.searchParams.set("code", "code-1");
    callback.searchParams.set("installation_id", "7");
    callback.searchParams.set("setup_action", "install");

    await githubOAuth.callback(callback);

    const [tokenUrl, init] = fetch.mock.calls[0]!;
    const form = new URLSearchParams(init?.body as string);

    expect(tokenUrl).toBe("https://github.com/login/oauth/access_token");
    expect(form.get("code")).toBe("code-1");
    expect(form.has("code_verifier")).toBe(false);
    await expect(githubOAuth.token(GRANT)).resolves.toBe("ghu_1");
  });
});

describe("serveGitHubPages", () => {
  const agent = {
    receiveOAuth: vi.fn(async () => ({ status: 200, body: "Connected" })),
  };

  let server: Server;
  let origin: string;

  beforeAll(async () => {
    server = serveGitHubPages(agent, process.env.GITHUB_APP_REDIRECT_URI!, 0);

    await once(server, "listening");
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => {
    server.close();
  });

  afterEach(() => {
    agent.receiveOAuth.mockClear();
  });

  it("finishes authorizations that carry a state", async () => {
    const response = await fetch(
      `${origin}/github/callback?state=s&code=c&setup_action=install`,
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Connected");
    expect(agent.receiveOAuth).toHaveBeenCalledOnce();
  });

  it("confirms repository access changes made outside a connection link", async () => {
    const response = await fetch(
      `${origin}/github/callback?code=c&installation_id=7&setup_action=update`,
    );

    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("x-frame-options")).toBe("DENY");

    expect(await response.text()).toContain(
      "<title>Repository access updated | AgentJam</title>",
    );

    expect(agent.receiveOAuth).not.toHaveBeenCalled();
  });

  it("explains a pending organization approval without consuming the link", async () => {
    const response = await fetch(
      `${origin}/github/callback?state=s&setup_action=request`,
    );

    expect(response.headers.get("content-type")).toContain("text/html");
    expect(await response.text()).toContain("approve the app");
    expect(agent.receiveOAuth).not.toHaveBeenCalled();
  });

  it("returns 404 for other paths", async () => {
    const response = await fetch(`${origin}/github/installed`);

    expect(response.status).toBe(404);
  });
});
