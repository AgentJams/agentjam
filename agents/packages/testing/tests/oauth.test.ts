import {
  ConnectionRevokedError,
  create,
  defineSkill,
  MemoryRelay,
  oauthConnection,
  type Agent,
} from "@agentjam/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryOAuthRelay } from "../src/index.js";

const GRANT = {
  requester: "alice",
  id: "task-1",
  principal: "alice@example.com",
};

const connection = oauthConnection({
  provider: "example",
  scopes: ["read"],
  clientId: "client-id",
  clientSecret: "client-secret",
  redirectUri: "https://reader.test/oauth/callback",
  endpoints: {
    authorize: "https://example.test/authorize",
    token: "https://example.test/token",
  },
});

const readAccount = defineSkill({
  name: "Read Account",
  description: "Reads the requester's example account",
  connections: [connection],
  perform: async () => "Read",
});

const connectReader = async (network: MemoryRelay) => {
  const handle = await create({
    name: "reader",
    network,
    description: "Reads example accounts",
    skills: [readAccount],
  });

  return handle.connect({ skills: [readAccount] });
};

const connectAccount = async () => {
  const authUrl = new URL((await connection.authorize(GRANT)) ?? "");

  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ access_token: "token-1", token_type: "bearer" }),
    ),
  );

  const callback = new URL("https://reader.test/oauth/callback");

  callback.searchParams.set("state", authUrl.searchParams.get("state")!);
  callback.searchParams.set("code", "code-1");
  await connection.callback(callback);

  return authUrl;
};

describe("MemoryOAuthRelay", () => {
  let reader: Agent | undefined;

  afterEach(async () => {
    vi.unstubAllGlobals();
    await reader?.close();
    reader = undefined;
  });

  it("links a holder no task holds, which a MemoryRelay refuses", async () => {
    reader = await connectReader(new MemoryRelay());

    await expect(connection.authorize(GRANT)).rejects.toThrow(
      /executes no task or schedule/,
    );

    await reader.close();
    reader = await connectReader(new MemoryOAuthRelay());

    await expect(connection.authorize(GRANT)).resolves.toMatch(
      /^https:\/\/example\.test\/authorize/,
    );
  });

  it("links a holder to consent, stores the grant its callback brings, and reads its token back", async () => {
    reader = await connectReader(new MemoryOAuthRelay());

    const authUrl = await connectAccount();

    expect(authUrl.origin + authUrl.pathname).toBe(
      "https://example.test/authorize",
    );

    expect(authUrl.searchParams.get("scope")).toBe("read");
    await expect(connection.token(GRANT)).resolves.toBe("token-1");
    await expect(connection.authorize(GRANT)).resolves.toBeUndefined();
  });

  it("forgets a holder's grant once it is released", async () => {
    reader = await connectReader(new MemoryOAuthRelay());

    await connectAccount();
    await connection.release(GRANT);

    await expect(connection.token(GRANT)).rejects.toBeInstanceOf(
      ConnectionRevokedError,
    );
  });
});
