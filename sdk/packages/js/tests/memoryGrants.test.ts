import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ActionRequest,
  Agent,
  ConnectionEvent,
  IncomingTask,
  OAuthConnection,
} from "../src/index.js";
import { connect, MemoryRelay } from "../src/index.js";
import { googleConnection } from "../src/platforms/google.js";
import { idTokenOf, launch } from "./helpers.js";

const gmail = "https://www.googleapis.com/auth/gmail.readonly";

const revokeUrl = "https://oauth2.googleapis.com/revoke";

const account = { id: "1234", name: "ada@example.com" };

const googleOf = () =>
  googleConnection({
    scopes: [gmail],
    clientId: "client-id",
    clientSecret: "client-secret",
    redirectUri: "https://executor.example/oauth/callback",
  });

/** The callback URL Google redirects the human to after they open the request's link. */
const approve = ({ actions }: ActionRequest) => {
  const state = new URL(actions[0]!.url).searchParams.get("state");

  return `/oauth/callback?code=code-1&state=${state}`;
};

const propose = (requester: Agent) =>
  requester.propose("inbox", "Summarize", { skill: "inbox" });

const watchEvents = (connection: OAuthConnection) => {
  const events: ConnectionEvent[] = [];
  connection.watch((event) => events.push(event));

  return events;
};

const connectInbox = (relay: MemoryRelay, google: OAuthConnection) =>
  connect({
    name: "inbox",
    network: relay,
    skills: [{ name: "inbox", connections: [google] }],
  });

describe("MemoryRelay OAuth grants", () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  let relay: MemoryRelay;
  let release: PromiseWithResolvers<void>;

  /**
   * Connects an "inbox" whose skill needs `google` and, once `holding`, holds each task until `release` resolves,
   * and an "alice" whose human consents at every link she hears of.
   */
  const setup = async ({ google = googleOf(), holding = false } = {}) => {
    const requests: ActionRequest[] = [];
    const started: IncomingTask[] = [];
    const inbox = await launch({
      name: "inbox",
      network: relay,
      skills: [
        {
          name: "inbox",
          description: "Summarizes your inbox",
          connections: [google],
        },
      ],
      onTask: async (task) => {
        const token = await task.credentials(google);
        started.push(task);
        if (holding) await release.promise;

        return `Token ${token}`;
      },
    });

    const requester = await launch({
      name: "alice",
      network: relay,
      onActionRequired: async (request) => {
        requests.push(request);
        await google.callback(approve(request));
      },
    });

    return { google, inbox, requester, requests, started };
  };

  beforeEach(() => {
    relay = new MemoryRelay({ humans: { alice: "ada@example.com" } });
    release = Promise.withResolvers();
    fetch.mockImplementation(async (url) =>
      url === revokeUrl
        ? new Response(null, { status: 200 })
        : Response.json({
            access_token: "access-1",
            expires_in: 3600,
            id_token: idTokenOf({ sub: "1234", email: "ada@example.com" }),
          }),
    );
    vi.stubGlobal("fetch", fetch);
  });

  afterEach(() => {
    release.resolve();
    fetch.mockReset();
    vi.unstubAllGlobals();
  });

  it("holds a task until its human connects, then keeps the grant for the human's next task", async () => {
    const { requester, requests } = await setup();

    const first = await propose(requester);
    await expect(first.result()).resolves.toEqual([
      expect.objectContaining({ text: "Token access-1" }),
    ]);
    const second = await propose(requester);

    await expect(second.result()).resolves.toEqual([
      expect.objectContaining({ text: "Token access-1" }),
    ]);
    expect(requests).toHaveLength(1);
  });

  it("files each grant under the human behind the task's chain", async () => {
    const { google, inbox, requester, started } = await setup({
      holding: true,
    });

    const task = await propose(requester);
    await vi.waitFor(() => expect(started).toHaveLength(1));

    await expect(inbox.grants(google)).resolves.toEqual([
      { requester: "alice", id: task.id, principal: "ada@example.com" },
    ]);
    await expect(
      inbox.account(google, { requester: "alice", id: task.id }),
    ).resolves.toEqual(account);
    expect(relay.accountsOf("alice", task.id)).toEqual([
      { provider: "google", ...account },
    ]);
  });

  it("shares an agent's grants between its sessions", async () => {
    const { requester, started } = await setup({ holding: true });
    const task = await propose(requester);
    await vi.waitFor(() => expect(started).toHaveLength(1));
    const google = googleOf();

    await connectInbox(relay, google);

    await expect(
      google.token({ requester: "alice", id: task.id }),
    ).resolves.toBe("access-1");
  });

  it("tells every live session of the executor once one revokes a grant its work holds", async () => {
    const google = googleOf();
    const { requester, started } = await setup({ google, holding: true });
    const task = await propose(requester);
    await vi.waitFor(() => expect(started).toHaveLength(1));
    const second = googleOf();
    await connectInbox(relay, second);
    const events = [watchEvents(google), watchEvents(second)];

    await google.revoke("ada@example.com");

    await vi.waitFor(() => expect(events[1]).toHaveLength(1));
    expect(events[0]).toEqual([
      expect.objectContaining({
        type: "revoked",
        principal: "ada@example.com",
      }),
    ]);
    await expect(task.result()).rejects.toThrow("removed the connection");
  });

  it("keeps each executor's grants from the others", async () => {
    const { requester, started } = await setup({ holding: true });
    const task = await propose(requester);
    await vi.waitFor(() => expect(started).toHaveLength(1));
    const google = googleOf();

    await launch({
      name: "scout",
      network: relay,
      skills: [{ name: "inbox", description: "", connections: [google] }],
    });

    await expect(
      google.authorize({
        requester: "alice",
        id: task.id,
        principal: "ada@example.com",
      }),
    ).rejects.toThrow(
      `scout executes no task or schedule ${task.id} for alice`,
    );
  });
});
