import { WebSocket } from "ws";
import { z } from "zod";
import type { Agent } from "../agent.js";
import type { OAuthConnection } from "../connections.js";
import { AgentJamError } from "../errors.js";
import type { DispatchedEvent, JsonObject } from "../types.js";
import {
  constructDiscordKey,
  directScope,
  readGatewayEvent,
} from "./discordEvents.js";
import type {
  DiscordInteraction,
  ReadInteraction,
} from "./discordInteractions.js";
import { readInteraction } from "./discordInteractions.js";

/** The Gateway intents `connectDiscordGateway()` can ask for, which decide the events Discord sends the bot. */
export const discordIntents = {
  guilds: 1 << 0,
  /** Privileged, and left out by default: enable it on the Developer Portal's Bot page to watch members join, change and leave. */
  guildMembers: 1 << 1,
  guildModeration: 1 << 2,
  guildExpressions: 1 << 3,
  guildIntegrations: 1 << 4,
  guildWebhooks: 1 << 5,
  guildInvites: 1 << 6,
  guildVoiceStates: 1 << 7,
  guildMessages: 1 << 9,
  guildMessageReactions: 1 << 10,
  directMessages: 1 << 12,
  /** Privileged: enable it on the Developer Portal's Bot page, or Discord sends messages without their text. */
  messageContent: 1 << 15,
  guildScheduledEvents: 1 << 16,
  autoModerationConfiguration: 1 << 20,
  autoModerationExecution: 1 << 21,
  guildMessagePolls: 1 << 24,
} as const;

/** A slash command to register for the app, as Discord's application command object, such as `{ name, description }`. */
export type DiscordCommand = JsonObject & { name: string; description: string };

/** Options for `connectDiscordGateway()`. */
export type DiscordGatewayOptions = {
  /** The skill's Discord connection, whose grants of a server end once the bot is removed from it. */
  connection: Pick<OAuthConnection, "revokeAccount">;
  /** The bot token on the Developer Portal's Bot page. Defaults to `DISCORD_BOT_TOKEN`. */
  botToken?: string;
  /** The `discordIntents` to ask for, combined with `|`. Defaults to every one but the privileged `guildMembers`. */
  intents?: number;
  /** The slash commands to register for the app once connected, replacing the ones registered before. */
  commands?: DiscordCommand[];
  /** Handles an event that couldn't be dispatched, or a Gateway that closed for good. Defaults to `console.error`. */
  onError?: (error: unknown) => void;
};

/** A connection to Discord's Gateway, which dispatches the bot's events until it's closed. */
export type DiscordGateway = {
  /** Disconnects from the Gateway, resolving once the socket closed. */
  close: () => Promise<void>;
};

/** A Discord message, as the `task.event.data` of a `message`, `mention` or `directMessage` run. */
export type DiscordMessageData = {
  messageId: string;
  channelId: string;
  /** The server's id, or null for a direct message. */
  guildId: string | null;
  userId: string;
  username: string;
  text: string;
  timestamp: string;
  /** The id of the message this one replies to, if any. */
  replyTo: string | null;
};

/** @internal Checks the data of a `message`, `mention` or `directMessage` event. */
export const discordMessageSchema = z.object({
  messageId: z.string(),
  channelId: z.string(),
  guildId: z.string().nullable(),
  userId: z.string(),
  username: z.string(),
  text: z.string(),
  timestamp: z.string(),
  replyTo: z.string().nullable(),
});

type GatewayPayload = {
  op: number;
  d: unknown;
  s?: number | null;
  t?: string | null;
};

type DiscordUser = { id: string; username: string };

type DiscordMessage = {
  id: string;
  channel_id: string;
  guild_id?: string;
  author: DiscordUser;
  content: string;
  timestamp: string;
  mentions?: DiscordUser[];
  message_reference?: { message_id?: string };
};

type ReadyEvent = {
  session_id: string;
  resume_gateway_url: string;
  user: DiscordUser;
  application: { id: string };
};

type GuildDeleteEvent = { id: string; unavailable?: boolean };

type GatewaySettings = Required<
  Pick<DiscordGatewayOptions, "connection" | "intents" | "onError">
> & {
  agent: Pick<Agent, "dispatch">;
  url: string;
  token: string;
};

/** @internal */
export const discordApi = "https://discord.com/api/v10";

const opcodes = {
  dispatch: 0,
  heartbeat: 1,
  identify: 2,
  resume: 6,
  reconnect: 7,
  invalidSession: 9,
  hello: 10,
  heartbeatAck: 11,
} as const;

const defaultIntents = Object.values(discordIntents)
  .filter((intent) => intent !== discordIntents.guildMembers)
  .reduce((intents, intent) => intents | intent);

/** Any close code but 1000 and 1001 keeps the session, so the next connection can resume it. */
const resumableCloseCode = 4000;

const fatalCloseReasons: Record<number, string> = {
  4004: "Discord refused the bot token",
  4010: "Discord refused the Gateway's shard",
  4011: "Discord requires sharding for a bot in this many servers",
  4012: "Discord refused the Gateway's API version",
  4013: "Discord refused the intents",
  4014: "Discord refused a privileged intent the bot isn't allowed, so enable it on the Developer Portal's Bot page or leave it out of `intents`",
};

const sessionResetCodes = new Set([4007, 4009]);

const maxRetryDelayMs = 60_000;

const computeBackoff = (failures: number) =>
  failures === 0
    ? 0
    : Math.min(maxRetryDelayMs, 1000 * 2 ** (failures - 1)) *
      (0.5 + Math.random() / 2);

const computeIdentifyDelay = () => 1000 + Math.random() * 4000;

const constructMessageData = (message: DiscordMessage): DiscordMessageData => ({
  messageId: message.id,
  channelId: message.channel_id,
  guildId: message.guild_id ?? null,
  userId: message.author.id,
  username: message.author.username,
  text: message.content,
  timestamp: message.timestamp,
  replyTo: message.message_reference?.message_id ?? null,
});

const readMessageEvents = (
  message: DiscordMessage,
  botUserId: string,
): DispatchedEvent[] => {
  if (message.author.id === botUserId) return [];

  const data = constructMessageData(message);
  const { guild_id: guild, channel_id: channel, author } = message;

  if (guild === undefined) {
    return [
      {
        id: message.id,
        eventKeys: [
          constructDiscordKey(directScope, "directMessage", author.id),
        ],
        summary: `Direct message from ${author.username}`,
        data,
      },
    ];
  }

  const isMention = (message.mentions ?? []).some(({ id }) => id === botUserId);
  const posted = {
    id: message.id,
    eventKeys: [
      constructDiscordKey(guild, "message", channel),
      constructDiscordKey(guild, "message"),
    ],
    summary: `New Discord message from ${author.username}`,
    data,
  };
  const mentioned = {
    id: message.id,
    eventKeys: [
      constructDiscordKey(guild, "mention", channel),
      constructDiscordKey(guild, "mention"),
    ],
    summary: `${author.username} mentioned the bot`,
    data,
  };

  return isMention ? [posted, mentioned] : [posted];
};

const requestDiscord = async (
  path: string,
  init: RequestInit,
  refusal: string,
) => {
  const response = await fetch(`${discordApi}${path}`, init);
  if (!response.ok) {
    throw new AgentJamError(
      `${refusal} (status ${response.status}): ${await response.text()}`,
    );
  }

  return response;
};

const getGatewayUrl = async (token: string) => {
  const response = await requestDiscord(
    "/gateway/bot",
    { headers: { authorization: `Bot ${token}` } },
    "Discord refused to share its Gateway's address",
  );

  return ((await response.json()) as { url: string }).url;
};

const registerCommands = (
  token: string,
  applicationId: string,
  commands: DiscordCommand[],
) =>
  requestDiscord(
    `/applications/${applicationId}/commands`,
    {
      method: "PUT",
      headers: {
        authorization: `Bot ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(commands),
    },
    "Discord refused to register the slash commands",
  );

const deferReply = (
  { id, token }: DiscordInteraction,
  { callbackType, subject }: ReadInteraction,
) =>
  requestDiscord(
    `/interactions/${id}/${token}/callback`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: callbackType }),
    },
    `Discord refused to defer the reply to ${subject}`,
  );

/** Holds one Gateway session, reconnecting and resuming it until it's closed or Discord refuses it for good. */
class GatewayClient {
  public applicationId = "";
  private socket: WebSocket | undefined;
  private session: { id: string; resumeUrl: string } | undefined;
  private sequence: number | null = null;
  private botUserId = "";
  private heartbeat: NodeJS.Timeout | undefined;
  private acknowledged = true;
  private retry: NodeJS.Timeout | undefined;
  private failures = 0;
  private nextDelayMs: number | undefined;
  private connected = false;
  private closed = false;
  private readonly ready = Promise.withResolvers<void>();

  constructor(private readonly settings: GatewaySettings) {}

  /** Connects, resolving once Discord accepts the bot, or rejecting if it refuses the bot for good. */
  public open() {
    this.dial();

    return this.ready.promise;
  }

  public async close() {
    this.closed = true;
    clearTimeout(this.retry);
    clearTimeout(this.heartbeat);

    const socket = this.socket;
    if (!socket || socket.readyState === WebSocket.CLOSED) return;

    const closed = new Promise((resolve) => socket.once("close", resolve));
    socket.close(1000);
    await closed;
  }

  private dial() {
    const url = new URL(this.session?.resumeUrl ?? this.settings.url);
    url.searchParams.set("v", "10");
    url.searchParams.set("encoding", "json");

    const socket = new WebSocket(url);
    this.socket = socket;

    // WARNING: every error is followed by a close, which decides whether to reconnect.
    socket.on("error", () => {});
    socket.on("message", (data: Buffer) =>
      this.receive(socket, JSON.parse(data.toString()) as GatewayPayload),
    );
    socket.once("close", (code: number, reason: Buffer) =>
      this.disconnect(socket, code, String(reason)),
    );
  }

  private send(socket: WebSocket, op: number, data: unknown) {
    socket.send(JSON.stringify({ op, d: data }));
  }

  private receive(socket: WebSocket, payload: GatewayPayload) {
    if (typeof payload.s === "number") this.sequence = payload.s;

    switch (payload.op) {
      case opcodes.hello: {
        const { heartbeat_interval: intervalMs } = payload.d as {
          heartbeat_interval: number;
        };
        this.startHeartbeat(socket, intervalMs);

        return this.greet(socket);
      }

      case opcodes.heartbeatAck:
        this.acknowledged = true;
        return;

      case opcodes.heartbeat:
        return this.beat(socket);

      case opcodes.reconnect:
        return socket.close(resumableCloseCode);

      case opcodes.invalidSession:
        if (payload.d !== true) {
          this.forgetSession();
          this.nextDelayMs = computeIdentifyDelay();
        }

        return socket.close(resumableCloseCode);

      case opcodes.dispatch:
        return this.handle(payload.t ?? "", payload.d);

      default:
        return;
    }
  }

  private greet(socket: WebSocket) {
    const { token, intents } = this.settings;

    if (this.session) {
      return this.send(socket, opcodes.resume, {
        token,
        session_id: this.session.id,
        seq: this.sequence,
      });
    }

    this.send(socket, opcodes.identify, {
      token,
      intents,
      properties: {
        os: process.platform,
        browser: "agentjam",
        device: "agentjam",
      },
    });
  }

  private startHeartbeat(socket: WebSocket, intervalMs: number) {
    this.acknowledged = true;

    const scheduleBeat = (delayMs: number) => {
      this.heartbeat = setTimeout(() => {
        if (!this.acknowledged) return socket.terminate();

        this.beat(socket);
        scheduleBeat(intervalMs);
      }, delayMs);
    };

    clearTimeout(this.heartbeat);
    scheduleBeat(intervalMs * Math.random());
  }

  private beat(socket: WebSocket) {
    this.acknowledged = false;
    this.send(socket, opcodes.heartbeat, this.sequence);
  }

  private handle(type: string, data: unknown) {
    switch (type) {
      case "READY":
        return this.attach(data as ReadyEvent);

      case "RESUMED":
        this.failures = 0;
        return;

      case "MESSAGE_CREATE":
        return this.dispatchAll(
          readMessageEvents(data as DiscordMessage, this.botUserId),
        );

      case "INTERACTION_CREATE":
        return void this.answerInteraction(data as DiscordInteraction);

      case "GUILD_DELETE":
        return void this.revokeGuild(data as GuildDeleteEvent);

      default:
        return this.dispatchAll(
          readGatewayEvent(type, data, {
            id: `discord:${this.session?.id}:${this.sequence}`,
            botUserId: this.botUserId,
          }),
        );
    }
  }

  private attach({
    session_id: id,
    resume_gateway_url: resumeUrl,
    user,
    application,
  }: ReadyEvent) {
    this.session = { id, resumeUrl };
    this.botUserId = user.id;
    this.applicationId = application.id;
    this.failures = 0;
    this.connected = true;
    this.ready.resolve();
  }

  private dispatchAll(events: DispatchedEvent[]) {
    for (const event of events) {
      this.settings.agent.dispatch(event).catch(this.settings.onError);
    }
  }

  private async answerInteraction(interaction: DiscordInteraction) {
    const read = readInteraction(interaction);
    if (!read) return;

    try {
      await deferReply(interaction, read);
      await this.settings.agent.dispatch(read.event);
    } catch (error) {
      this.settings.onError(error);
    }
  }

  private async revokeGuild({ id, unavailable }: GuildDeleteEvent) {
    if (unavailable) return;

    await this.settings.connection
      .revokeAccount({
        id,
        reason: "The bot was removed from the Discord server",
      })
      .catch(this.settings.onError);
  }

  private disconnect(socket: WebSocket, code: number, reason: string) {
    if (socket !== this.socket) return;

    clearTimeout(this.heartbeat);
    this.socket = undefined;
    if (this.closed) return;

    const fatalReason = fatalCloseReasons[code];
    if (fatalReason !== undefined) {
      return this.lose(
        new AgentJamError(
          `${fatalReason} (close code ${code}${reason && `: ${reason}`})`,
        ),
      );
    }

    if (sessionResetCodes.has(code)) this.forgetSession();

    const delayMs = this.nextDelayMs ?? computeBackoff(this.failures);
    this.nextDelayMs = undefined;
    this.failures += 1;
    this.retry = setTimeout(() => this.dial(), delayMs);
  }

  private forgetSession() {
    this.session = undefined;
    this.sequence = null;
  }

  private lose(error: AgentJamError) {
    this.closed = true;
    if (this.connected) return this.settings.onError(error);

    this.ready.reject(error);
  }
}

/**
 * Connects the bot to Discord's Gateway and dispatches its events to `agent`, under the keys `discordTriggers()`
 * subscribe to: messages and mentions in servers, and direct messages, leaving out the bot's own. It defers the reply
 * to each slash command within Discord's three seconds, so the run can answer it, and ends the grants of a server
 * once the bot is removed from it. It heartbeats, and reconnects and resumes the session when the socket drops.
 * Every instance of the agent can connect one, since the relay starts one run per event.
 *
 * @param agent The connected agent whose skills declare `discordTriggers()`.
 * @param options The skill's Discord connection, the bot token, intents, and slash commands to register.
 * @returns The Gateway, resolved once Discord accepted the bot and the commands are registered.
 * @throws {AgentJamError} If there's no bot token, or Discord refuses it, an intent, or the commands.
 */
export const connectDiscordGateway = async (
  agent: Pick<Agent, "dispatch">,
  {
    connection,
    botToken = process.env.DISCORD_BOT_TOKEN,
    intents = defaultIntents,
    commands,
    onError = console.error,
  }: DiscordGatewayOptions,
): Promise<DiscordGateway> => {
  if (!botToken) {
    throw new AgentJamError(
      "connectDiscordGateway() needs a botToken option or the DISCORD_BOT_TOKEN environment variable",
    );
  }

  const url = await getGatewayUrl(botToken);
  const client = new GatewayClient({
    agent,
    connection,
    intents,
    onError,
    url,
    token: botToken,
  });
  await client.open();

  if (commands) {
    await registerCommands(botToken, client.applicationId, commands).catch(
      async (error: unknown) => {
        await client.close();
        throw error;
      },
    );
  }

  return { close: () => client.close() };
};
