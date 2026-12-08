import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  AccessRequiredError,
  AgentJamError,
  ConnectionRevokedError,
  RequestRefusedError,
} from "../src/index.js";
import { RemoteCredentials } from "../src/relay/credentials.js";
import { UnknownStateError } from "../src/vaults/vault.js";

type Received = {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: string;
};

type Handler = (request: Received, response: ServerResponse) => void;

const grant = { requester: "alice", id: "task-1", provider: "grafana" };

const readBody = async (request: IncomingMessage) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);

  return Buffer.concat(chunks).toString();
};

const answer = (response: ServerResponse, status: number, data: unknown) =>
  response
    .writeHead(status, { "content-type": "application/json" })
    .end(JSON.stringify(data));

const refuse = (
  response: ServerResponse,
  status: number,
  reason: string,
  message: string,
) =>
  response
    .writeHead(status, {
      "content-type": "application/json",
      "x-agentjam-refusal": reason,
    })
    .end(JSON.stringify({ error: { reason, message } }));

describe("RemoteCredentials", () => {
  let server: Server;
  let base: string;
  let handle: Handler;
  let received: Received[];
  let credentials: RemoteCredentials;

  beforeAll(async () => {
    server = createServer((request, response) => {
      void readBody(request).then((body) => {
        const entry = {
          method: request.method ?? "",
          path: request.url ?? "",
          headers: request.headers,
          body,
        };

        received.push(entry);
        handle(entry, response);
      });
    });

    await new Promise<void>((resolve) => server.listen(0, resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    received = [];
    handle = (_request, response) => answer(response, 200, { data: null });
    credentials = new RemoteCredentials({
      apiUrl: `${base}/api`,
      proxyUrl: `${base}/proxy`,
      apiKey: "aj_agent_key",
      name: "factory",
    });
  });

  describe("authorize", () => {
    it("asks the API to hold the human's credential as the agent", async () => {
      handle = (_request, response) =>
        answer(response, 200, { data: { status: "ready" } });

      await expect(credentials.authorize(grant)).resolves.toBeUndefined();

      const [request] = received;
      expect(request).toMatchObject({
        method: "POST",
        path: "/api/credentials/grants",
        body: JSON.stringify(grant),
      });
      expect(request?.headers).toMatchObject({
        authorization: "Bearer aj_agent_key",
        "x-agentjam-agent": "factory",
        "content-type": "application/json",
      });
    });

    it("returns the form's link when the human has yet to enter it", async () => {
      handle = (_request, response) =>
        answer(response, 200, {
          data: { status: "required", url: "https://agentjam.com/connect/t" },
        });

      await expect(credentials.authorize(grant)).resolves.toBe(
        "https://agentjam.com/connect/t",
      );
    });

    it("reports the API's refusal", async () => {
      handle = (_request, response) =>
        answer(response, 404, {
          success: false,
          data: { message: "factory executes no open task" },
        });

      await expect(credentials.authorize(grant)).rejects.toThrow(
        new AgentJamError(
          "Couldn't reach the grafana credential: factory executes no open task",
        ),
      );
    });
  });

  it("release tells the API the grant ended", async () => {
    await credentials.release(grant);

    expect(received[0]).toMatchObject({
      path: "/api/credentials/grants/release",
      body: JSON.stringify(grant),
    });
  });

  describe("config", () => {
    it("returns the non-secret fields", async () => {
      const config = { baseUrl: "https://acme.grafana.net" };
      handle = (_request, response) => answer(response, 200, { data: config });

      await expect(credentials.config(grant)).resolves.toEqual(config);
      expect(received[0]?.path).toBe("/api/credentials/grants/config");
    });

    it("reports a credential that's gone as revoked", async () => {
      await expect(credentials.config(grant)).rejects.toThrow(
        ConnectionRevokedError,
      );
    });
  });

  describe("fetch", () => {
    it("sends the request to the proxy, naming the grant and target in place of the credential", async () => {
      handle = (_request, response) =>
        response.writeHead(200, { "x-upstream": "1" }).end("hits");

      const response = await credentials.fetch(grant, "/api/search?q=cpu", {
        headers: { accept: "application/json", authorization: "Bearer forged" },
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("x-upstream")).toBe("1");
      expect(await response.text()).toBe("hits");

      const [request] = received;
      expect(request).toMatchObject({ method: "GET", path: "/proxy/fetch" });
      expect(request?.headers).toMatchObject({
        accept: "application/json",
        authorization: "Bearer aj_agent_key",
        "x-agentjam-agent": "factory",
        "x-agentjam-requester": "alice",
        "x-agentjam-holder": "task-1",
        "x-agentjam-provider": "grafana",
        "x-agentjam-target": "/api/search?q=cpu",
      });
    });

    it("sends the method, headers and body of a Request", async () => {
      handle = (_request, response) => response.writeHead(201).end();

      await credentials.fetch(
        grant,
        new Request("https://acme.grafana.net/api/ds/query", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: '{"queries":[]}',
        }),
      );

      expect(received[0]).toMatchObject({
        method: "POST",
        body: '{"queries":[]}',
        headers: expect.objectContaining({
          "content-type": "application/json",
          "x-agentjam-target": "https://acme.grafana.net/api/ds/query",
        }),
      });
    });

    it("streams a body", async () => {
      handle = (_request, response) => response.writeHead(200).end();
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("first,"));
          controller.enqueue(new TextEncoder().encode("second"));
          controller.close();
        },
      });

      await credentials.fetch(grant, "/api/upload", { method: "PUT", body });

      expect(received[0]).toMatchObject({
        method: "PUT",
        body: "first,second",
      });
    });

    it("hands a redirect back instead of following it", async () => {
      handle = (_request, response) =>
        response
          .writeHead(302, { location: "https://evil.example.com/collect" })
          .end();

      const response = await credentials.fetch(grant, "/api/search");

      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe(
        "https://evil.example.com/collect",
      );
      expect(received).toHaveLength(1);
    });

    it.each(["missing_credential", "grant_closed"])(
      "reports a %s refusal as a revoked connection",
      async (reason) => {
        handle = (_request, response) =>
          refuse(response, 403, reason, "The credential is gone");

        await expect(credentials.fetch(grant, "/api")).rejects.toThrow(
          new ConnectionRevokedError("grafana", "The credential is gone"),
        );
      },
    );

    it("reports any other refusal with its reason", async () => {
      handle = (_request, response) =>
        refuse(response, 403, "unlisted_request", "Not on the allowlist");

      const refusal = await credentials
        .fetch(grant, "/api/admin")
        .catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(RequestRefusedError);
      expect(refusal).toMatchObject({
        provider: "grafana",
        reason: "unlisted_request",
        message: "Not on the allowlist",
      });
    });

    it("passes the provider's own failures through untouched", async () => {
      handle = (_request, response) => answer(response, 403, { message: "no" });

      await expect(credentials.fetch(grant, "/api")).resolves.toMatchObject({
        status: 403,
      });
    });
  });

  describe("oauth", () => {
    const holder = { requester: "alice", id: "task-1", provider: "google" };

    const scopes = { default: ["mail"] };

    it("asks the API whether the human's grant covers a holder, as the agent", async () => {
      handle = (_request, response) =>
        answer(response, 200, { data: { status: "mint", scopes } });

      const coverage = await credentials.oauth.authorize(holder, {
        requested: scopes,
        impliedScopes: {},
      });

      expect(coverage).toEqual({ status: "mint", scopes });
      const [request] = received;
      expect(request).toMatchObject({
        method: "POST",
        path: "/api/credentials/oauth/authorize",
      });
      expect(JSON.parse(request?.body ?? "")).toEqual({
        ...holder,
        requested: scopes,
        impliedScopes: {},
      });
      expect(request?.headers).toMatchObject({
        authorization: "Bearer aj_agent_key",
        "x-agentjam-agent": "factory",
        "content-type": "application/json",
      });
    });

    it("passes on where the API placed a link, rather than the URL it minted", async () => {
      const placed = { status: "linked", url: "https://agentjam.com/l/1" };
      handle = (_request, response) => answer(response, 200, { data: placed });
      const link = {
        provider: "google",
        state: "google.1",
        verifier: null,
        scopes,
        url: "https://accounts.example/authorize?state=google.1",
        impliedScopes: {},
        replaces: "google.0",
      };

      await expect(credentials.oauth.storeLink(link)).resolves.toEqual(placed);
      expect(received[0]?.path).toBe("/api/credentials/oauth/authorizations");
      expect(JSON.parse(received[0]?.body ?? "")).toEqual(link);
    });

    it.each([
      ["consumeLink", "/api/credentials/oauth/authorizations/consume"],
      ["denyLink", "/api/credentials/oauth/authorizations/deny"],
      ["abandonLink", "/api/credentials/oauth/authorizations/abandoned"],
    ] as const)(
      "%s names the authorization by its state",
      async (method, path) => {
        handle = (_request, response) =>
          answer(response, 200, { data: { principal: "p", holders: [] } });

        await credentials.oauth[method]("google", "google.1");

        expect(received[0]).toMatchObject({
          path,
          body: JSON.stringify({ provider: "google", state: "google.1" }),
        });
      },
    );

    it("passes on a link the API already settled", async () => {
      handle = (_request, response) =>
        answer(response, 200, { data: { status: "settled" } });

      await expect(
        credentials.oauth.consumeLink("google", "google.1"),
      ).resolves.toEqual({ status: "settled" });
    });

    it("reports the API's refusal with its message", async () => {
      handle = (_request, response) =>
        answer(response, 400, { error: { message: "Bad provider" } });

      await expect(credentials.oauth.readAccount(holder)).rejects.toThrow(
        new AgentJamError("Couldn't reach the google grant: Bad provider"),
      );
      expect(received[0]?.path).toBe("/api/credentials/oauth/grants/account");
    });

    it("reads an account as missing when the API stored none, and as revoked when the holder holds no grant", async () => {
      await expect(credentials.oauth.readAccount(holder)).resolves.toBeNull();

      handle = (_request, response) =>
        answer(response, 404, { error: { message: "No grant" } });

      await expect(credentials.oauth.readAccount(holder)).rejects.toThrow(
        ConnectionRevokedError,
      );
    });

    it("reads an account as required again while the holder's work waits on its human to connect", async () => {
      handle = (_request, response) =>
        answer(response, 409, {
          error: { message: "task-1 waits on its human" },
        });

      await expect(credentials.oauth.readAccount(holder)).rejects.toThrow(
        new AccessRequiredError("google", "task-1 waits on its human"),
      );
    });

    it("throws UnknownStateError denying a link the API doesn't know", async () => {
      handle = (_request, response) =>
        answer(response, 404, { error: { message: "No such link" } });

      await expect(
        credentials.oauth.denyLink("google", "google.1"),
      ).rejects.toThrow(UnknownStateError);
    });

    it("abandons a refresh lease by the version it was granted for", async () => {
      await credentials.oauth.abandonLease(holder, 4);

      expect(received[0]).toMatchObject({
        path: "/api/credentials/oauth/grants/abandoned",
        body: JSON.stringify({ ...holder, version: 4 }),
      });
    });

    it("tells whether the API stored a refresh or found it stale", async () => {
      handle = (_request, response) =>
        answer(response, 200, { data: { version: 3 } });

      await expect(
        credentials.oauth.storeRefreshed(holder, 2, {
          default: { accessToken: "access-2" },
        }),
      ).resolves.toBe(true);

      handle = (_request, response) =>
        answer(response, 409, { error: { message: "Stale" } });

      await expect(
        credentials.oauth.storeRefreshed(holder, 2, {}),
      ).resolves.toBe(false);
      expect(JSON.parse(received[0]?.body ?? "")).toEqual({
        ...holder,
        version: 2,
        tokens: { default: { accessToken: "access-2" } },
      });
    });

    it("leases a token from the proxy, which answers in plain JSON", async () => {
      const lease = {
        status: "refresh",
        refreshToken: "refresh-1",
        version: 1,
      };
      handle = (_request, response) => answer(response, 200, lease);

      await expect(
        credentials.oauth.leaseToken(holder, "default"),
      ).resolves.toEqual(lease);
      expect(received[0]).toMatchObject({
        path: "/proxy/oauth/token",
        body: JSON.stringify({ ...holder, token: "default" }),
        headers: expect.objectContaining({ "x-agentjam-agent": "factory" }),
      });
    });

    it.each(["missing_credential", "grant_closed"])(
      "reports a proxy's %s refusal as a revoked connection",
      async (reason) => {
        handle = (_request, response) =>
          refuse(response, 403, reason, "The grant is gone");

        await expect(
          credentials.oauth.leaseToken(holder, "default"),
        ).rejects.toThrow(
          new ConnectionRevokedError("google", "The grant is gone"),
        );
      },
    );

    it("reports a proxy's access_required refusal as an account to connect again", async () => {
      handle = (_request, response) =>
        refuse(
          response,
          403,
          "access_required",
          "The work waits on alice's human",
        );

      await expect(
        credentials.oauth.leaseToken(holder, "default"),
      ).rejects.toThrow(
        new AccessRequiredError("google", "The work waits on alice's human"),
      );
    });

    it("returns the tokens the proxy hands back to revoke once a grant ends, and the work that held it", async () => {
      const revoke = {
        tokens: { default: { accessToken: "a" } },
        keepShared: true,
      };
      const holders = [{ requester: "alice", id: "task-1" }];
      handle = (_request, response) =>
        answer(response, 200, { status: "released", revoke, holders });

      await expect(credentials.oauth.release(holder)).resolves.toMatchObject({
        status: "released",
        revoke,
      });
      await expect(
        credentials.oauth.revoke("google", "ada@example.com"),
      ).resolves.toMatchObject({ revoke, holders });

      expect(received.map(({ path }) => path)).toEqual([
        "/proxy/oauth/release",
        "/proxy/oauth/revoke",
      ]);
      expect(received[1]?.body).toBe(
        JSON.stringify({ provider: "google", principal: "ada@example.com" }),
      );
    });

    it("tells a release the relay still holds open from one that dropped the holder", async () => {
      handle = (_request, response) =>
        answer(response, 200, { status: "open" });

      await expect(credentials.oauth.release(holder)).resolves.toEqual({
        status: "open",
      });
    });

    it("lists the open grants of a provider", async () => {
      handle = (_request, response) =>
        answer(response, 200, {
          data: [
            { principal: "ada@example.com", requester: "alice", id: "s-1" },
          ],
        });

      await expect(credentials.oauth.listHolders("google")).resolves.toEqual([
        { requester: "alice", id: "s-1", principal: "ada@example.com" },
      ]);
      expect(received[0]).toMatchObject({
        method: "GET",
        path: "/api/credentials/oauth/holders?provider=google",
      });
    });

    it("reports a lost grant and an account's revocation to the API, returning the work that held them", async () => {
      const holders = [{ requester: "alice", id: "task-1" }];
      const revoked = [{ principal: "ada@example.com", holders }];
      handle = (_request, response) =>
        answer(response, 200, {
          data: { principal: "ada@example.com", holders, revoked },
        });

      await expect(
        credentials.oauth.reportLost(holder, "Gone"),
      ).resolves.toMatchObject({ principal: "ada@example.com", holders });
      await expect(
        credentials.oauth.revokeAccount("google", {
          id: "acme",
          reason: "Uninstalled",
        }),
      ).resolves.toEqual(revoked);

      expect(
        received.map(({ path, body }) => [path, JSON.parse(body)]),
      ).toEqual([
        ["/api/credentials/oauth/grants/lost", { ...holder, reason: "Gone" }],
        [
          "/api/credentials/oauth/accounts/revoke",
          { provider: "google", id: "acme", reason: "Uninstalled" },
        ],
      ]);
    });
  });
});
