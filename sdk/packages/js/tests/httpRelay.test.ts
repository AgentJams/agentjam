import { request } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type {
  ActionRequest,
  Agent,
  Attachment,
  RelayServer,
  Skill,
} from "../src/index.js";
import {
  AgentExistsError,
  AgentJamError,
  AgentNotFoundError,
  artifact,
  attachment,
  connect as connectAgent,
  ConnectionRevokedError,
  defineSkill,
  HttpRelay,
  InvalidInputError,
  MemoryRelay,
  MessagesNotAcceptedError,
  serveRelay,
  SkillRequiredError,
} from "../src/index.js";
import { googleConnection } from "../src/platforms/google.js";
import { grafanaConnection } from "../src/platforms/grafana.js";
import { report } from "./files.js";
import {
  card,
  idTokenOf,
  join,
  launch,
  type LaunchOptions,
  manualRelay,
  sleep,
} from "./helpers.js";

const messageTo = (to: string, id: string, text = id) => ({
  type: "message" as const,
  id,
  to,
  conversationId: "c",
  text,
});

const proposalTo = (to: string, id: string) => ({
  type: "task.propose" as const,
  id,
  to,
  text: id,
});

const appraise: Skill = {
  name: "appraise",
  description: "Appraises an item",
  price: { model: "flat", amountCents: 500, currency: "usd" },
};

const greet = defineSkill({
  name: "greet",
  description: "Greets someone by name",
  input: z.object({ name: z.string() }),
  perform: (task) => `Hello, ${task.input.name}!`,
});

const logo: Skill = { name: "logo", description: "Designs a logo" };

async function* bytes() {
  yield new Uint8Array([1, 2]);
  yield new Uint8Array([3]);
}

const unsupported = (feature: string) =>
  new AgentJamError(`The served relay doesn't ${feature}`);

const describeFile = async (file: Attachment) => ({
  name: file.name,
  mimeType: file.mimeType,
  bytes: [...new Uint8Array(await file.bytes())],
});

const googleOf = () =>
  googleConnection({
    scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
    clientId: "client-id",
    clientSecret: "client-secret",
    redirectUri: "https://executor.example/oauth/callback",
  });

/** Opens a session's stream by hand, as an agent process would before it crashes, and resolves with its session id. */
const openRawStream = (url: string, name: string) => {
  const opened = Promise.withResolvers<{
    session: string;
    abort: () => void;
  }>();
  const stream = request(`${url}/agents/${name}/stream`, (response) => {
    response.setEncoding("utf8");
    response.on("data", (text: string) => {
      const [, data] = text.match(/event: connected\ndata: (.*)\n/) ?? [];
      if (!data) return;

      const { session } = JSON.parse(data) as { session: string };
      opened.resolve({ session, abort: () => stream.destroy() });
    });
  });

  stream.on("error", () => {});
  stream.end();

  return opened.promise;
};

describe("HttpRelay", () => {
  let server: RelayServer;
  let network: HttpRelay;
  let agents: Agent[];

  const launchOn = async (options: Omit<LaunchOptions, "network">) => {
    const agent = await launch({ ...options, network });
    agents.push(agent);

    return agent;
  };

  beforeEach(async () => {
    server = await serveRelay(new MemoryRelay(), { port: 0 });
    network = new HttpRelay({ url: server.url });
    agents = [];
  });

  afterEach(async () => {
    await Promise.all(agents.map((agent) => agent.close()));
    await server.close();
  });

  describe("profiles", () => {
    it("creates and updates the agents the served relay stores", async () => {
      await expect(
        network.create("bob", { description: "Bob" }),
      ).resolves.toEqual({
        card: { name: "bob", description: "Bob", skills: [] },
      });
      await expect(
        network.update("bob", { description: "Robert" }),
      ).resolves.toEqual({
        card: { name: "bob", description: "Robert", skills: [] },
      });
    });

    it("refuses to create an agent twice", async () => {
      await network.create("bob", {});

      await expect(network.create("bob", {})).rejects.toThrow(
        new AgentExistsError('An agent named "bob" already exists'),
      );
    });

    it("refuses to update or connect an agent the relay doesn't store", async () => {
      const missing = new AgentJamError(
        'No agent named "ghost" exists. Create it with create()',
      );

      await expect(network.update("ghost", {})).rejects.toThrow(missing);
      await expect(network.connect("ghost", async () => {})).rejects.toThrow(
        missing,
      );
    });

    it("refreshes the card of its connections once it updates their agent", async () => {
      const bob = await join(network, card("bob"));

      await network.update("bob", { description: "Robert" });

      expect(bob.connection.card.description).toBe("Robert");
    });

    it("connects many sessions of one agent, but only one per instance", async () => {
      await network.create("alice", {});
      const connect = () =>
        network.connect(
          "alice",
          async () => {},
          {},
          { instanceId: "worker-1" },
        );

      const first = await connect();

      await expect(connect()).rejects.toThrow(
        new AgentJamError(
          'Instance "worker-1" of "alice" is already connected',
        ),
      );

      await first.close();
    });

    it("can't reach a relay that isn't running", async () => {
      await server.close();

      await expect(network.create("bob", {})).rejects.toThrow(
        new AgentJamError(`Could not reach the relay at ${server.url}`),
      );
      server = await serveRelay(new MemoryRelay(), { port: 0 });
    });
  });

  describe("messages", () => {
    it("answer with the recipient's reply", async () => {
      await launchOn({
        name: "greeter",
        onMessage: (message) => `Hello, ${message.text}!`,
      });
      const alice = await launchOn({ name: "alice" });

      await expect(alice.send("greeter", "Alice")).resolves.toMatchObject({
        text: "Hello, Alice!",
      });
    });

    it("carry their conversation's answered turns", async () => {
      const alice = await join(network, card("alice"));
      const bob = await join(network, card("bob"));

      await alice.connection.send(messageTo("bob", "m1", "1"));
      await bob.connection.send({
        type: "reply",
        id: "r1",
        to: "alice",
        replyTo: "m1",
        text: "2",
      });
      await alice.connection.send(messageTo("bob", "m2", "3"));

      await vi.waitFor(() => expect(bob.inbox).toHaveLength(2));
      expect(bob.inbox[1]).toMatchObject({
        id: "m2",
        from: "alice",
        history: [
          { id: "m1", from: "alice", to: "bob", text: "1" },
          { id: "r1", from: "bob", to: "alice", text: "2" },
        ],
      });
    });

    it("are refused by an agent that connected without onMessage", async () => {
      await launchOn({ name: "worker", onTask: () => "Done" });
      const alice = await launchOn({ name: "alice" });

      await expect(alice.send("worker", "Hi")).rejects.toThrow(
        new MessagesNotAcceptedError("worker"),
      );
    });

    it("arrive in the order they were sent, even when sent at once", async () => {
      const alice = await join(network, card("alice"));
      const bob = await join(network, card("bob"));
      const ids = Array.from({ length: 20 }, (_, index) => `m${index}`);

      await Promise.all(
        ids.map((id) => alice.connection.send(messageTo("bob", id))),
      );

      await vi.waitFor(() => expect(bob.inbox).toHaveLength(ids.length));
      expect(bob.inbox.map(({ id }) => id)).toEqual(ids);
    });
  });

  describe("tasks", () => {
    it("run from proposal to result", async () => {
      await launchOn({
        name: "designer",
        onTask: (task) => `Logo for ${task.text}`,
      });
      const alice = await launchOn({ name: "alice" });

      const task = await alice.propose("designer", "Acme");

      await expect(task.result()).resolves.toMatchObject([
        { type: "text", text: "Logo for Acme" },
      ]);
    });

    it("are refused with input their skill's schema doesn't accept", async () => {
      await launchOn({ name: "greeter", skills: [greet] });
      const alice = await launchOn({ name: "alice" });

      await expect(
        alice.propose("greeter", "Greet", {
          skill: "greet",
          input: { name: 42 },
        }),
      ).rejects.toThrow(
        new InvalidInputError(
          "greeter",
          `Input for the "greet" skill doesn't match its schema: input/name must be string`,
        ),
      );
    });

    it("are refused without a skill by an agent that prices one", async () => {
      await launchOn({
        name: "seller",
        skills: [appraise],
        onTask: () => "Done",
      });
      const alice = await launchOn({ name: "alice" });

      await expect(alice.propose("seller", "Anything")).rejects.toThrow(
        new SkillRequiredError(
          "seller",
          `"seller" charges for its skills, so propose again with skill set to one of: "appraise" (Appraises an item)`,
        ),
      );
    });

    it("can't reach an agent that isn't connected", async () => {
      const alice = await launchOn({ name: "alice" });

      await expect(alice.propose("ghost", "Anything")).rejects.toThrow(
        new AgentNotFoundError("ghost"),
      );
    });

    it("are recalled and listed by the agent that ran them", async () => {
      const listed = Promise.withResolvers<unknown[]>();
      await launchOn({
        name: "designer",
        skills: [logo],
        onTask: async (task, agent) => {
          if (task.text !== "Latest") return `Design for ${task.text}`;

          const { tasks } = await task.listHistory();
          const recalled = await agent.recallTask({
            requester: tasks[0]!.requester,
            taskId: tasks[0]!.id,
          });
          listed.resolve([tasks, recalled]);

          return "Done";
        },
      });
      const alice = await launchOn({ name: "alice" });

      const first = await alice.propose("designer", "First", { skill: "logo" });
      await first.result();
      const latest = await alice.propose("designer", "Latest", {
        skill: "logo",
      });
      await latest.result();

      await expect(listed.promise).resolves.toEqual([
        [
          expect.objectContaining({
            requester: "alice",
            id: first.id,
            status: "completed",
            createdAt: expect.any(Date),
            endedAt: expect.any(Date),
          }),
        ],
        expect.objectContaining({
          id: first.id,
          artifacts: [expect.objectContaining({ text: "Design for First" })],
        }),
      ]);
    });

    it("have their text artifacts read whole by either party", async () => {
      const alice = await join(network, card("alice"));
      const bob = await join(network, card("bob"));
      const text = "A long design brief";

      await alice.connection.send(proposalTo("bob", "t1"));
      await bob.connection.send({
        type: "task.accept",
        id: "a1",
        to: "alice",
        replyTo: "t1",
      });
      await bob.connection.send({
        type: "task.artifact",
        id: "x1",
        to: "alice",
        taskId: "t1",
        artifactId: "brief",
        kind: "text",
        chunk: text,
        last: true,
      });
      await bob.connection.send({
        type: "task.complete",
        id: "c1",
        to: "alice",
        taskId: "t1",
      });

      const ref = { requester: "alice", taskId: "t1", artifactId: "brief" };
      await expect(bob.connection.readText!(ref)).resolves.toBe(text);
      await expect(alice.connection.readText!(ref)).resolves.toBe(text);
    });

    it("can't reach a secret connection's credential", async () => {
      const grafana = grafanaConnection({
        descriptions: { token: "A Viewer token" },
      });
      await launchOn({
        name: "factory",
        skills: [
          {
            name: "investigate",
            description: "Investigates an alert",
            connections: [grafana],
          },
        ],
        onTask: async (task) => {
          const response = await task.connectionFetch(grafana)("/api/search");
          return response.text();
        },
      });
      const alice = await launchOn({ name: "alice" });

      const task = alice.propose("factory", "Why is CPU high?", {
        skill: "investigate",
      });

      await expect(task.then((proposed) => proposed.result())).rejects.toThrow(
        /holds no credentials/,
      );
    });
  });

  describe("OAuth grants", () => {
    const realFetch = globalThis.fetch;
    const fetch = vi.fn<typeof globalThis.fetch>();
    let release: PromiseWithResolvers<void>;

    /** Connects an "inbox" that holds each task until `release` resolves, and an "alice" whose human consents at every link. */
    const setupInbox = async (google = googleOf()) => {
      const requests: ActionRequest[] = [];
      const started: string[] = [];
      const inbox = await launchOn({
        name: "inbox",
        skills: [{ name: "inbox", description: "", connections: [google] }],
        onTask: async (task) => {
          const token = await task.credentials(google);
          started.push(task.id);
          await release.promise;

          return `Token ${token}`;
        },
      });

      const requester = await launchOn({
        name: "alice",
        onActionRequired: async (action) => {
          requests.push(action);
          const state = new URL(action.actions[0]!.url).searchParams.get(
            "state",
          );
          await google.callback(`/oauth/callback?code=code-1&state=${state}`);
        },
      });

      return { google, inbox, requester, requests, started };
    };

    beforeEach(() => {
      release = Promise.withResolvers();
      fetch.mockImplementation(async (input, init) => {
        const url = input instanceof Request ? input.url : input.toString();
        if (url.startsWith(server.url)) return realFetch(input, init);
        if (url === "https://oauth2.googleapis.com/revoke") {
          return new Response(null, { status: 200 });
        }

        return Response.json({
          access_token: "access-1",
          expires_in: 3600,
          id_token: idTokenOf({ sub: "1234", email: "ada@example.com" }),
        });
      });
      vi.stubGlobal("fetch", fetch);
    });

    afterEach(() => {
      release.resolve();
      fetch.mockReset();
      vi.unstubAllGlobals();
    });

    it("keep the grant a human connected through the served relay for their next task", async () => {
      const { requester, requests } = await setupInbox();
      release.resolve();

      const first = await requester.propose("inbox", "Summarize", {
        skill: "inbox",
      });
      await first.result();
      const second = await requester.propose("inbox", "Summarize", {
        skill: "inbox",
      });

      await expect(second.result()).resolves.toEqual([
        expect.objectContaining({ text: "Token access-1" }),
      ]);
      expect(requests).toHaveLength(1);
    });

    it("are shared by every process of an agent", async () => {
      const { requester, started } = await setupInbox();
      const task = await requester.propose("inbox", "Summarize", {
        skill: "inbox",
      });
      await vi.waitFor(() => expect(started).toHaveLength(1));
      const google = googleOf();

      const other = await connectAgent({
        name: "inbox",
        network: new HttpRelay({ url: server.url }),
        skills: [{ name: "inbox", connections: [google] }],
      });
      agents.push(other);

      await expect(
        google.token({ requester: "alice", id: task.id }),
      ).resolves.toBe("access-1");
      await expect(
        other.account(google, { requester: "alice", id: task.id }),
      ).resolves.toEqual({ id: "1234", name: "ada@example.com" });
    });

    it("refuse a token and an account once the human's grant is revoked", async () => {
      const { google, inbox, requester, started } = await setupInbox();
      const task = await requester.propose("inbox", "Summarize", {
        skill: "inbox",
      });
      await vi.waitFor(() => expect(started).toHaveLength(1));
      const holder = { requester: "alice", id: task.id };

      await google.revoke("guest:alice");

      await expect(google.token(holder)).rejects.toThrow(
        new ConnectionRevokedError(
          "google",
          "The account isn't connected for this task",
        ),
      );
      await expect(inbox.account(google, holder)).rejects.toThrow(
        ConnectionRevokedError,
      );
      await expect(task.result()).rejects.toThrow("removed the connection");
    });

    it("answer only the routes of the grant API and credential proxy", async () => {
      const inbox = await launchOn({ name: "inbox" });
      const { session, abort } = await openRawStream(server.url, inbox.name);

      const response = await realFetch(
        `${server.url}/sessions/${session}/credentials/oauth/unknown`,
        { method: "POST", body: "{}" },
      );

      expect(response.status).toBe(404);

      abort();
    });
  });

  describe("files", () => {
    it("reach the requester as file artifacts, from sized and streamed sources", async () => {
      await launchOn({
        name: "reporter",
        onTask: () => [
          report,
          artifact(bytes(), {
            name: "data.bin",
            mimeType: "application/x-data",
          }),
        ],
      });
      const alice = await launchOn({ name: "alice" });

      const task = await alice.propose("reporter", "Write the Q3 report");
      const files = (await task.result()).filter(
        (result) => result.type === "file",
      );

      await expect(Promise.all(files.map(describeFile))).resolves.toEqual([
        {
          name: "q3.pdf",
          mimeType: "application/pdf",
          bytes: [...Buffer.from("%PDF-1.7")],
        },
        { name: "data.bin", mimeType: "application/x-data", bytes: [1, 2, 3] },
      ]);
    });

    it("reach the executor as attachments, which it forwards to another agent", async () => {
      const forwarded = Promise.withResolvers<Attachment[]>();
      await launchOn({
        name: "carol",
        onTask: (task) => {
          forwarded.resolve(task.attachments);
          return "Done";
        },
      });
      await launchOn({
        name: "bob",
        onTask: async (task, agent) => {
          const passed = await agent.propose("carol", "Summarize", {
            attachments: task.attachments,
          });
          await passed.result();

          return "Forwarded";
        },
      });
      const alice = await launchOn({ name: "alice" });

      const task = await alice.propose("bob", "Pass these on", {
        attachments: [attachment("Meeting notes", { name: "notes.txt" })],
      });
      await task.result();

      const [notes] = await forwarded.promise;
      await expect(notes!.text()).resolves.toBe("Meeting notes");
      expect(notes).toMatchObject({
        name: "notes.txt",
        mimeType: "text/plain",
      });
    });

    it("stop uploading once the signal aborts", async () => {
      const alice = await join(network, card("alice"));

      await expect(
        alice.connection.upload!(new File(["x"], "x.txt"), AbortSignal.abort()),
      ).rejects.toMatchObject({ name: "AbortError" });
    });
  });

  describe("sessions", () => {
    it("tell their peers what they abandoned once close() resolves", async () => {
      const alice = await join(network, card("alice"));
      const bob = await join(network, card("bob"));
      await alice.connection.send(proposalTo("bob", "p1"));
      await vi.waitFor(() => expect(bob.inbox).toHaveLength(1));

      await bob.connection.close();

      await vi.waitFor(() =>
        expect(alice.inbox).toEqual([
          expect.objectContaining({
            type: "disconnect",
            from: "bob",
            abandoned: ["p1"],
          }),
        ]),
      );
      await expect(
        bob.connection.send(messageTo("alice", "m1")),
      ).rejects.toThrow(
        new AgentJamError('The connection for "bob" is closed'),
      );
    });

    it("tell their peers what they abandoned once their stream drops without a close", async () => {
      const alice = await join(network, card("alice"));
      await network.create("bob", {});
      const { abort } = await openRawStream(server.url, "bob");
      await alice.connection.send(proposalTo("bob", "p1"));

      abort();

      await vi.waitFor(() =>
        expect(alice.inbox).toEqual([
          expect.objectContaining({
            type: "disconnect",
            from: "bob",
            abandoned: ["p1"],
          }),
        ]),
      );
    });

    it("report a lost connection once the relay shuts down", async () => {
      await network.create("alice", {});
      const onError = vi.fn<(error: AgentJamError) => void>();
      const alice = await network.connect("alice", async () => {}, { onError });

      await server.close();

      await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
      expect(onError.mock.calls[0]![0]).toBeInstanceOf(AgentJamError);
      await expect(alice.send(messageTo("alice", "m1"))).rejects.toThrow(
        onError.mock.calls[0]![0],
      );
      server = await serveRelay(new MemoryRelay(), { port: 0 });
    });

    it("stay connected while pings arrive, and report a lost connection once they stop", async () => {
      await server.close();
      server = await serveRelay(new MemoryRelay(), {
        port: 0,
        pingInterval: 10,
      });
      const timing = { heartbeatTimeout: 100 };
      const pinged = new HttpRelay({ url: server.url, timing });
      const onError = vi.fn<(error: AgentJamError) => void>();
      await pinged.create("alice", {});
      await pinged.connect("alice", async () => {}, { onError });

      await sleep(300);
      expect(onError).not.toHaveBeenCalled();

      await server.close();
      server = await serveRelay(new MemoryRelay(), {
        port: 0,
        pingInterval: 60_000,
      });
      const silent = new HttpRelay({ url: server.url, timing });
      await silent.create("bob", {});
      await silent.connect("bob", async () => {}, { onError });

      await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(2));
      expect(onError).toHaveBeenLastCalledWith(
        new AgentJamError(`The relay at ${server.url} stopped responding`),
      );
    });
  });

  describe("the server", () => {
    it("answers requests it has no route for with a 404", async () => {
      const response = await fetch(`${server.url}/nowhere`);

      expect(response.status).toBe(404);
    });

    it("refuses requests for a session that isn't open", async () => {
      const response = await fetch(`${server.url}/sessions/gone/requests`, {
        method: "POST",
        body: JSON.stringify({ type: "find", ref: "1", query: {} }),
      });

      expect(response.status).toBe(404);
    });

    it("refuses request frames it doesn't serve", async () => {
      await network.create("bob", {});
      const { session, abort } = await openRawStream(server.url, "bob");

      const response = await fetch(
        `${server.url}/sessions/${session}/requests`,
        {
          method: "POST",
          body: JSON.stringify({ type: "rate", ref: "1", review: {} }),
        },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        type: "failed",
        code: "invalid_frame",
      });

      abort();
    });

    it("answers a malformed request with a 500", async () => {
      const response = await fetch(`${server.url}/agents`, {
        method: "POST",
        body: "not json",
      });

      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toMatchObject({
        code: "internal",
      });
    });

    it("refuses what the relay it serves can't do", async () => {
      await server.close();
      server = await serveRelay(manualRelay().relay, { port: 0 });
      network = new HttpRelay({ url: server.url });
      const { connection } = await join(network, card("alice"));
      const task = { requester: "bob", taskId: "t1" };

      await expect(connection.recall!(task)).rejects.toThrow(
        unsupported("keep tasks"),
      );
      await expect(connection.history!(task, {})).rejects.toThrow(
        unsupported("keep tasks"),
      );
      await expect(
        connection.readText!({ ...task, artifactId: "a1" }),
      ).rejects.toThrow(unsupported("keep texts"));
      await expect(
        connection.upload!(new File(["x"], "x.txt")),
      ).rejects.toThrow(unsupported("store files"));

      await connection.close();
    });

    it("finds connected agents, leaving out other agents' private skills", async () => {
      const audit: Skill = {
        name: "audit",
        description: "Audits the books",
        visibility: "private",
        perform: () => "Audited",
      };
      await launchOn({ name: "bob", skills: [audit, logo] });
      const alice = await join(network, card("alice"));

      const found = await alice.connection.find({ query: "bob" });

      expect(found).toEqual([
        expect.objectContaining({
          name: "bob",
          skills: [expect.objectContaining({ name: "logo" })],
        }),
      ]);
      await alice.connection.close();
    });
  });
});
