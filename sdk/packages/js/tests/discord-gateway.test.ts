import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import type {
  CredentialSource,
  DispatchedEvent,
  IncomingTask,
  OutgoingTask,
} from "../src/index.js";
import { MemoryRelay } from "../src/index.js";
import type { DiscordGateway } from "../src/platforms/discord.js";
import {
  connectDiscordGateway,
  discordIntents,
  discordTriggers,
} from "../src/platforms/discord.js";
import type { AccountRevocation } from "../src/providers.js";
import { drain, expectEventsParsed, launch } from "./helpers.js";

type Payload = { op: number; d: unknown; s?: number; t?: string };

const botToken = "bot-token";

const defaultIntents = Object.values(discordIntents)
  .filter((intent) => intent !== discordIntents.guildMembers)
  .reduce((intents, intent) => intents | intent);

const ready = {
  session_id: "session-1",
  user: { id: "B1", username: "helper" },
  application: { id: "A1" },
};

const messageOf = (overrides: Record<string, unknown> = {}) => ({
  id: "M1",
  channel_id: "C1",
  guild_id: "G1",
  author: { id: "U1", username: "alice" },
  content: "Can someone review this?",
  timestamp: "2026-03-02T09:00:00.000000+00:00",
  mentions: [],
  ...overrides,
});

/**
 * Discord's Gateway, speaking just enough of its protocol: it says hello on connect, accepts any identify with READY
 * and any resume with RESUMED, and acknowledges heartbeats. `closeOnGreeting` refuses the next identify or resume.
 */
class FakeGateway {
  public readonly received: Payload[] = [];
  public readonly paths: string[] = [];
  public heartbeatIntervalMs = 45_000;
  public closeOnGreeting: number | undefined;
  private socket: WebSocket | undefined;
  private sequence = 0;

  private constructor(private readonly server: WebSocketServer) {
    server.on("connection", (socket, request) => {
      this.socket = socket;
      this.paths.push(request.url ?? "");
      this.send({
        op: 10,
        d: { heartbeat_interval: this.heartbeatIntervalMs },
      });
      socket.on("message", (data: Buffer) =>
        this.answer(JSON.parse(data.toString()) as Payload),
      );
    });
  }

  public static async start() {
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise((resolve) => server.once("listening", resolve));

    return new FakeGateway(server);
  }

  public get url() {
    return `ws://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  public sent(op: number) {
    return this.received.filter((payload) => payload.op === op);
  }

  public dispatch(type: string, data: unknown) {
    this.sequence += 1;
    this.send({ op: 0, t: type, s: this.sequence, d: data });
  }

  public send(payload: Payload) {
    this.socket?.send(JSON.stringify(payload));
  }

  public close(code: number, reason = "") {
    this.socket?.close(code, reason);
  }

  public drop() {
    this.socket?.terminate();
  }

  public async stop() {
    for (const client of this.server.clients) client.terminate();
    await new Promise((resolve) => this.server.close(resolve));
  }

  private answer(payload: Payload) {
    this.received.push(payload);

    if (payload.op === 1) return this.send({ op: 11, d: null });
    if (payload.op !== 2 && payload.op !== 6) return;
    if (this.closeOnGreeting !== undefined)
      return this.close(this.closeOnGreeting, "Refused");

    if (payload.op === 6) return this.dispatch("RESUMED", {});

    this.dispatch("READY", {
      ...ready,
      resume_gateway_url: `${this.url}/resume`,
    });
  }
}

let gateway: FakeGateway;
let opened: DiscordGateway | undefined;
const fetch = vi.fn<typeof globalThis.fetch>();
const dispatched: DispatchedEvent[] = [];
const agent = {
  dispatch: vi.fn<(event: DispatchedEvent) => Promise<void>>(async (event) => {
    dispatched.push(event);
  }),
};
const connection = {
  revokeAccount: vi.fn<(revocation: AccountRevocation) => Promise<void>>(
    async () => {},
  ),
};

const discord: CredentialSource & typeof connection = {
  ...connection,
  provider: "discord",
  scopes: { default: ["identify"] },
  authorize: async () => undefined,
  token: async () => "discord-1",
  account: async () => ({ id: "G1", subject: "U1" }),
  release: async () => {},
  watch: () => () => {},
};

const triggers = discordTriggers(discord);

const connect = async (options: Record<string, unknown> = {}) => {
  opened = await connectDiscordGateway(agent, {
    connection,
    botToken,
    ...options,
  });

  return opened;
};

beforeEach(async () => {
  gateway = await FakeGateway.start();
  fetch.mockImplementation(async (input) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input);
    if (pathname === "/api/v10/gateway/bot") {
      return Response.json({ url: gateway.url, shards: 1 });
    }

    return new Response(null, { status: 204 });
  });
  vi.stubGlobal("fetch", fetch);
});

afterEach(async () => {
  await opened?.close();
  opened = undefined;
  await gateway.stop();
  dispatched.splice(0);
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("connectDiscordGateway", () => {
  it("identifies with the bot token and every intent but the privileged guildMembers at the Gateway Discord names", async () => {
    await connect();

    expect(fetch).toHaveBeenCalledWith(
      "https://discord.com/api/v10/gateway/bot",
      { headers: { authorization: "Bot bot-token" } },
    );
    expect(gateway.paths).toEqual(["/?v=10&encoding=json"]);
    expect(gateway.sent(2)).toEqual([
      {
        op: 2,
        d: {
          token: botToken,
          intents: defaultIntents,
          properties: expect.objectContaining({ browser: "agentjam" }),
        },
      },
    ]);
  });

  it("dispatches messages in servers, and mentions of the bot, leaving out its own messages", async () => {
    await connect();

    gateway.dispatch(
      "MESSAGE_CREATE",
      messageOf({ author: { id: "B1", username: "helper" } }),
    );
    gateway.dispatch("MESSAGE_CREATE", messageOf());
    gateway.dispatch(
      "MESSAGE_CREATE",
      messageOf({ id: "M2", mentions: [{ id: "B1", username: "helper" }] }),
    );

    await vi.waitFor(() => expect(dispatched).toHaveLength(3));
    expect(dispatched).toEqual([
      {
        id: "M1",
        eventKeys: ["discord:G1:message:C1", "discord:G1:message"],
        summary: "New Discord message from alice",
        data: {
          messageId: "M1",
          channelId: "C1",
          guildId: "G1",
          userId: "U1",
          username: "alice",
          text: "Can someone review this?",
          timestamp: "2026-03-02T09:00:00.000000+00:00",
          replyTo: null,
        },
      },
      expect.objectContaining({
        id: "M2",
        eventKeys: ["discord:G1:message:C1", "discord:G1:message"],
      }),
      expect.objectContaining({
        id: "M2",
        eventKeys: ["discord:G1:mention:C1", "discord:G1:mention"],
        summary: "alice mentioned the bot",
      }),
    ]);
    await expectEventsParsed(triggers.message, dispatched);
  });

  it("dispatches a direct message under its sender's key", async () => {
    await connect();

    gateway.dispatch(
      "MESSAGE_CREATE",
      messageOf({
        guild_id: undefined,
        message_reference: { message_id: "M0" },
      }),
    );

    await vi.waitFor(() => expect(dispatched).toHaveLength(1));
    expect(dispatched[0]).toMatchObject({
      eventKeys: ["discord:@me:directMessage:U1"],
      summary: "Direct message from alice",
      data: { guildId: null, replyTo: "M0" },
    });
    await expectEventsParsed(triggers.directMessage, dispatched);
  });

  it("defers the reply to a slash command, then dispatches it with the interaction's token", async () => {
    await connect();

    gateway.dispatch("INTERACTION_CREATE", {
      id: "I1",
      token: "interaction-token",
      type: 2,
      application_id: "A1",
      guild_id: "G1",
      channel_id: "C1",
      member: { user: { id: "U1", username: "alice" } },
      data: { name: "standup", options: [{ name: "team", value: "web" }] },
    });

    await vi.waitFor(() => expect(dispatched).toHaveLength(1));
    expect(fetch).toHaveBeenCalledWith(
      "https://discord.com/api/v10/interactions/I1/interaction-token/callback",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: 5 }),
      },
    );
    expect(dispatched[0]).toEqual({
      id: "I1",
      eventKeys: ["discord:G1:command:standup"],
      summary: "alice ran /standup",
      data: {
        interactionId: "I1",
        token: "interaction-token",
        applicationId: "A1",
        guildId: "G1",
        channelId: "C1",
        userId: "U1",
        name: "standup",
        options: [{ name: "team", value: "web" }],
      },
    });
    await expectEventsParsed(triggers.command, dispatched);
  });

  it("files a slash command run in a direct message under its name and the person who ran it", async () => {
    await connect();

    gateway.dispatch("INTERACTION_CREATE", {
      id: "I1",
      token: "interaction-token",
      type: 2,
      application_id: "A1",
      user: { id: "U1", username: "alice" },
      data: { name: "standup" },
    });

    await vi.waitFor(() => expect(dispatched).toHaveLength(1));
    expect(dispatched[0]?.eventKeys).toEqual([
      "discord:@me:command:standup:U1",
    ]);
  });

  it("reports a slash command whose reply Discord refused to defer, without dispatching it", async () => {
    const onError = vi.fn<(error: unknown) => void>();
    fetch.mockResolvedValueOnce(Response.json({ url: gateway.url }));
    fetch.mockResolvedValueOnce(
      new Response("Unknown interaction", { status: 404 }),
    );
    await connect({ onError });

    gateway.dispatch("INTERACTION_CREATE", {
      id: "I1",
      token: "interaction-token",
      type: 2,
      application_id: "A1",
      user: { id: "U1", username: "alice" },
      data: { name: "standup" },
    });

    await vi.waitFor(() => expect(onError).toHaveBeenCalled());
    expect(onError.mock.lastCall?.[0]).toHaveProperty(
      "message",
      "Discord refused to defer the reply to /standup (status 404): Unknown interaction",
    );
    expect(dispatched).toEqual([]);
  });

  it("dispatches a Gateway event under its type's keys, identified by the session and sequence", async () => {
    await connect();

    const reaction = {
      user_id: "U1",
      channel_id: "C1",
      message_id: "M1",
      guild_id: "G1",
      emoji: { id: null, name: "👀" },
    };
    gateway.dispatch("MESSAGE_REACTION_ADD", reaction);

    await vi.waitFor(() => expect(dispatched).toHaveLength(1));
    expect(dispatched[0]).toEqual({
      id: "discord:session-1:2",
      eventKeys: [
        "discord:G1:message_reaction_add",
        "discord:G1:message_reaction_add:C1",
      ],
      summary: "Discord message_reaction_add by U1 in C1",
      data: {
        type: "message_reaction_add",
        guildId: "G1",
        channelId: "C1",
        userId: "U1",
        event: reaction,
      },
    });
    await expectEventsParsed(triggers.message_reaction_add, dispatched);
  });

  it("files a thread under its parent channel, and a server update under the server", async () => {
    await connect();

    gateway.dispatch("THREAD_CREATE", {
      id: "T1",
      guild_id: "G1",
      parent_id: "C1",
      owner_id: "U1",
    });
    gateway.dispatch("GUILD_UPDATE", { id: "G1", name: "Acme" });

    await vi.waitFor(() => expect(dispatched).toHaveLength(2));
    expect(dispatched.map(({ eventKeys }) => eventKeys)).toEqual([
      ["discord:G1:thread_create", "discord:G1:thread_create:C1"],
      ["discord:G1:guild_update"],
    ]);
  });

  it("leaves out the bot's own events, events outside a server, and types without a trigger", async () => {
    await connect();

    gateway.dispatch("MESSAGE_REACTION_ADD", {
      user_id: "B1",
      channel_id: "C1",
      guild_id: "G1",
    });
    gateway.dispatch("MESSAGE_REACTION_ADD", {
      user_id: "U1",
      channel_id: "D1",
    });
    gateway.dispatch("TYPING_START", { user_id: "U1", guild_id: "G1" });
    gateway.dispatch("GUILD_ROLE_CREATE", {
      guild_id: "G1",
      role: { id: "R1" },
    });

    await vi.waitFor(() => expect(dispatched).toHaveLength(1));
    expect(dispatched[0]?.eventKeys).toEqual(["discord:G1:guild_role_create"]);
  });

  it.each([
    [
      "a button click",
      3,
      6,
      "component",
      { custom_id: "approve", component_type: 2 },
    ],
    [
      "a modal submission",
      5,
      5,
      "modal",
      { custom_id: "feedback", components: [] },
    ],
  ])(
    "acknowledges %s, then dispatches it under its custom id",
    async (_case, type, callbackType, kind, data) => {
      await connect();

      gateway.dispatch("INTERACTION_CREATE", {
        id: "I1",
        token: "interaction-token",
        type,
        application_id: "A1",
        guild_id: "G1",
        channel_id: "C1",
        member: { user: { id: "U1", username: "alice" } },
        message: { id: "M1" },
        data,
      });

      await vi.waitFor(() => expect(dispatched).toHaveLength(1));
      expect(fetch).toHaveBeenCalledWith(
        "https://discord.com/api/v10/interactions/I1/interaction-token/callback",
        expect.objectContaining({
          body: JSON.stringify({ type: callbackType }),
        }),
      );
      expect(dispatched[0]).toEqual({
        id: "I1",
        eventKeys: [`discord:G1:${kind}:${data.custom_id}`],
        summary: `alice used the ${kind} ${data.custom_id}`,
        data: {
          interactionId: "I1",
          token: "interaction-token",
          applicationId: "A1",
          guildId: "G1",
          channelId: "C1",
          userId: "U1",
          customId: data.custom_id,
          messageId: "M1",
          data,
        },
      });
      await expectEventsParsed(
        triggers[kind as "component" | "modal"],
        dispatched,
      );
    },
  );

  it("dispatches nothing for an interaction it doesn't read", async () => {
    await connect();

    gateway.dispatch("INTERACTION_CREATE", {
      id: "I1",
      token: "interaction-token",
      type: 4,
      application_id: "A1",
      user: { id: "U1", username: "alice" },
      data: { name: "standup" },
    });
    gateway.dispatch("INTERACTION_CREATE", {
      id: "I2",
      token: "interaction-token",
      type: 3,
      application_id: "A1",
      user: { id: "U1", username: "alice" },
      data: {},
    });
    gateway.dispatch("INTERACTION_CREATE", {
      id: "I3",
      token: "interaction-token",
      type: 2,
      application_id: "A1",
      user: { id: "U1", username: "alice" },
      data: {},
    });
    gateway.dispatch("INTERACTION_CREATE", {
      id: "I4",
      token: "interaction-token",
      type: 2,
      application_id: "A1",
      data: { name: "standup" },
    });
    gateway.dispatch("GUILD_ROLE_DELETE", { guild_id: "G1", role_id: "R1" });

    await vi.waitFor(() => expect(dispatched).toHaveLength(1));
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("ends the grants of a server the bot was removed from, but not of one in an outage", async () => {
    await connect();

    gateway.dispatch("GUILD_DELETE", { id: "G2", unavailable: true });
    gateway.dispatch("GUILD_DELETE", { id: "G1" });

    await vi.waitFor(() => expect(connection.revokeAccount).toHaveBeenCalled());
    expect(connection.revokeAccount.mock.calls).toEqual([
      [{ id: "G1", reason: "The bot was removed from the Discord server" }],
    ]);
  });

  it("heartbeats with the last sequence, and right away when Discord asks", async () => {
    gateway.heartbeatIntervalMs = 20;
    await connect();
    gateway.dispatch("MESSAGE_CREATE", messageOf());

    await vi.waitFor(() =>
      expect(gateway.sent(1).map(({ d }) => d)).toContain(2),
    );
    const beats = gateway.sent(1).length;
    gateway.heartbeatIntervalMs = 45_000;
    gateway.send({ op: 1, d: null });

    await vi.waitFor(() =>
      expect(gateway.sent(1).length).toBeGreaterThan(beats),
    );
  });

  it.each([
    ["the socket drops", () => gateway.drop()],
    ["Discord asks it to reconnect", () => gateway.send({ op: 7, d: null })],
  ])("resumes the session at its resume URL when %s", async (_, interrupt) => {
    await connect();
    gateway.dispatch("MESSAGE_CREATE", messageOf());

    interrupt();

    await vi.waitFor(() => expect(gateway.sent(6)).toHaveLength(1));
    expect(gateway.paths).toEqual([
      "/?v=10&encoding=json",
      "/resume?v=10&encoding=json",
    ]);
    expect(gateway.sent(6)[0]?.d).toEqual({
      token: botToken,
      session_id: "session-1",
      seq: 2,
    });
  });

  it("identifies again at the Gateway's address once Discord times the session out", async () => {
    await connect();

    gateway.close(4009, "Session timed out");

    await vi.waitFor(() => expect(gateway.sent(2)).toHaveLength(2));
    expect(gateway.paths).toEqual([
      "/?v=10&encoding=json",
      "/?v=10&encoding=json",
    ]);
  });

  it("identifies again after a second once Discord can't resume the session", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    await connect();

    gateway.send({ op: 9, d: false });

    await vi.waitFor(() => expect(gateway.sent(2)).toHaveLength(2), {
      timeout: 2000,
    });
    expect(gateway.sent(6)).toEqual([]);
  });

  it.each([
    [4004, "Discord refused the bot token (close code 4004: Refused)"],
    [4014, "Discord refused a privileged intent the bot isn't allowed"],
  ])(
    "rejects when Discord closes the Gateway with %i",
    async (code, message) => {
      gateway.closeOnGreeting = code;

      await expect(connect()).rejects.toThrow(message);

      expect(gateway.paths).toHaveLength(1);
    },
  );

  it("reports a Gateway Discord closes for good after connecting, without reconnecting", async () => {
    const onError = vi.fn<(error: unknown) => void>();
    await connect({ onError });

    gateway.close(4004, "Authentication failed");

    await vi.waitFor(() => expect(onError).toHaveBeenCalled());
    expect(onError.mock.lastCall?.[0]).toHaveProperty(
      "message",
      "Discord refused the bot token (close code 4004: Authentication failed)",
    );
    expect(gateway.paths).toHaveLength(1);
  });

  it("registers the slash commands once Discord accepts the bot", async () => {
    const commands = [{ name: "standup", description: "Runs the standup" }];

    await connect({ commands });

    expect(fetch).toHaveBeenLastCalledWith(
      "https://discord.com/api/v10/applications/A1/commands",
      {
        method: "PUT",
        headers: {
          authorization: "Bot bot-token",
          "content-type": "application/json",
        },
        body: JSON.stringify(commands),
      },
    );
  });

  it("reads the bot token from DISCORD_BOT_TOKEN, and needs one", async () => {
    vi.stubEnv("DISCORD_BOT_TOKEN", "env-token");
    opened = await connectDiscordGateway(agent, { connection });
    await opened.close();
    vi.stubEnv("DISCORD_BOT_TOKEN", "");

    await expect(connectDiscordGateway(agent, { connection })).rejects.toThrow(
      "connectDiscordGateway() needs a botToken option or the DISCORD_BOT_TOKEN environment variable",
    );
    expect(gateway.sent(2)[0]?.d).toMatchObject({ token: "env-token" });
  });

  it("stops reconnecting once closed", async () => {
    const gatewayConnection = await connect();

    await gatewayConnection.close();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(gateway.paths).toHaveLength(1);
  });
});

describe("a Discord bot", () => {
  it("runs each schedule watching mentions of the bot, with what it needs to reply", async () => {
    const executed: IncomingTask[] = [];
    const relay = new MemoryRelay();
    const assistant = await launch({
      name: "assistant",
      network: relay,
      skills: [
        {
          name: "assistant",
          description: "Answers questions in Discord",
          triggers,
          connections: [discord],
        },
      ],
      onTask: (task) => {
        executed.push(task);
        return "Replied in the channel";
      },
    });
    const alice = await launch({ name: "alice", network: relay });
    opened = await connectDiscordGateway(assistant, {
      connection: discord,
      botToken,
    });

    const schedule = await alice.schedule(
      "assistant",
      "Answer questions in #launch",
      {
        skill: "assistant",
        trigger: { name: "mention", config: { channel: "C1" } },
      },
    );
    const runs: OutgoingTask[] = [];
    void drain(schedule.runs(), runs);
    gateway.dispatch("MESSAGE_CREATE", messageOf());
    gateway.dispatch(
      "MESSAGE_CREATE",
      messageOf({ id: "M2", mentions: [{ id: "B1", username: "helper" }] }),
    );

    await vi.waitFor(() => expect(runs).toHaveLength(1));
    expect(executed.map(({ event }) => event?.data)).toEqual([
      expect.objectContaining({ messageId: "M2", channelId: "C1" }),
    ]);
    expect(runs.map(({ event }) => event)).toEqual([
      { id: "M2", summary: "alice mentioned the bot" },
    ]);
  });
});
