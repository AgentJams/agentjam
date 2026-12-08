import type {
  CredentialSource,
  OAuthConnection,
  OAuthPresetOptions,
} from "../connections.js";
import { AgentJamError } from "../errors.js";
import { constructEventSchema } from "../inputs.js";
import type { Account, OAuthProfile, TokenResponse } from "../providers.js";
import {
  constructStandardProfile,
  defaultToken,
  postForm,
} from "../providers.js";
import type { JsonSchema, Trigger } from "../types.js";
import {
  channelProperty,
  constructDiscordKey,
  constructEventTriggers,
  directScope,
  readConfigText,
  readDiscordAccount,
} from "./discordEvents.js";
import {
  discordApi,
  discordMessageSchema,
  type DiscordMessageData,
} from "./discordGateway.js";
import type {
  DiscordCommandData,
  DiscordComponentData,
} from "./discordInteractions.js";
import {
  constructInteractionTrigger,
  discordCommandSchema,
  discordComponentSchema,
} from "./discordInteractions.js";
import { constructOAuthPreset } from "./presets.js";

const discordIcon = `<svg viewBox="0 0 24 24"><path fill="#5865F2" d="M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z"/></svg>`;

export type { DiscordEventData, DiscordEventName } from "./discordEvents.js";
export {
  connectDiscordGateway,
  discordIntents,
  type DiscordCommand,
  type DiscordGateway,
  type DiscordGatewayOptions,
  type DiscordMessageData,
} from "./discordGateway.js";
export type {
  DiscordCommandData,
  DiscordComponentData,
} from "./discordInteractions.js";

/** Options for `discordConnection()`. */
export type DiscordConnectionOptions = OAuthPresetOptions & {
  /** The permissions the bot asks for in the server, as Discord's permission bitfield, such as `"2048"` to send messages. Defaults to none. */
  permissions?: string;
  /** The user scopes to request besides `bot` and `identify`, such as `guilds`. */
  scopes?: string[];
};

type DiscordUser = { id: string; username?: string };

const discordEndpoints = {
  authorize: "https://discord.com/oauth2/authorize",
  token: "https://discord.com/api/oauth2/token",
  revoke: "https://discord.com/api/oauth2/token/revoke",
};

/** The scopes every authorization asks for besides the skill's, so the bot joins a server and names who added it. */
const installScopes = ["bot", "identify"];

const guildInstall = "0";

const readGuild = ({ guild }: TokenResponse): Account | undefined => {
  if (typeof guild !== "object" || guild === null) return undefined;

  const { id, name } = guild as Record<string, unknown>;
  if (typeof id !== "string") return undefined;

  return { id, ...(typeof name === "string" && { name }) };
};

const fetchUser = async (accessToken: string) => {
  const response = await fetch(`${discordApi}/users/@me`, {
    headers: { authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) {
    throw new AgentJamError(
      `Discord refused to name the connected user (status ${response.status})`,
    );
  }

  return (await response.json()) as DiscordUser;
};

/**
 * Builds the profile of Discord's bot authorization flow with `permissions`, which adds the bot to the server the human
 * picks. Every authorization also asks for `identify`, so the account is the server, with the human who added the bot
 * as its `subject`.
 *
 * @param permissions The bot's permissions in the server, as Discord's permission bitfield.
 * @returns The profile.
 */
export const constructDiscordProfile = (permissions = "0"): OAuthProfile => {
  const standardProfile = constructStandardProfile(discordEndpoints);

  return {
    ...standardProfile,
    pkce: false,
    constructAuthorizeParams: (scopes) => {
      const requested = new Set([
        ...installScopes,
        ...(scopes[defaultToken] ?? []),
      ]);

      return {
        scope: [...requested].join(" "),
        permissions,
        integration_type: guildInstall,
      };
    },
    parseTokens: (body, previous) => {
      const account = readGuild(body);

      return {
        ...standardProfile.parseTokens(body, previous),
        ...(account && { account }),
      };
    },
    fetchAccount: async ({ accessToken }, named) => {
      if (!named) {
        throw new AgentJamError(
          "Discord's token response names no server, so the bot wasn't added to one",
        );
      }

      const { id } = await fetchUser(accessToken);

      return { ...named, subject: id };
    },
    revokeTokens: async (
      { accessToken, refreshToken },
      { clientId, clientSecret },
    ) => {
      const credentials = Buffer.from(`${clientId}:${clientSecret}`);
      const response = await postForm(
        discordEndpoints.revoke,
        { token: refreshToken ?? accessToken },
        { authorization: `Basic ${credentials.toString("base64")}` },
      );
      if (!response.ok) {
        throw new AgentJamError(
          `Discord refused to revoke the grant (status ${response.status})`,
        );
      }
    },
  };
};

/** How to run Discord's bot authorization flow for a bot without permissions of its own, which roles can grant later. */
export const discordProfile = constructDiscordProfile();

/**
 * Connects a skill to the Discord server a human adds the bot to, naming the human as the account's `subject`. The bot
 * acts with its own bot token, while `credentials()` returns the human's token for the user `scopes`. The client
 * settings left out are read from `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET` and `DISCORD_REDIRECT_URI`.
 *
 * @param options The bot's permissions and the user scopes to request.
 * @returns A connection to list in a skill's `connections`.
 * @throws {AgentJamError} If a client setting is neither passed nor set in the environment.
 */
export const discordConnection = ({
  permissions,
  scopes = [],
  ...options
}: DiscordConnectionOptions = {}): OAuthConnection<"default"> =>
  constructOAuthPreset(
    {
      provider: "discord",
      profile: constructDiscordProfile(permissions),
      prefix: "DISCORD",
      label: "Discord",
      icon: discordIcon,
    },
    { ...options, scopes },
  );

const channelConfig: JsonSchema = {
  type: "object",
  properties: { channel: channelProperty },
};

const watchChannel =
  (
    kind: "message" | "mention",
    connection: CredentialSource,
  ): Trigger["onScheduleActive"] =>
  async (schedule, context) => {
    const { id } = await readDiscordAccount(context, connection);
    const channel = readConfigText(schedule, "channel");

    return { eventKeys: [constructDiscordKey(id, kind, channel)] };
  };

/**
 * Triggers that run a schedule on what `connectDiscordGateway()` dispatches, for a skill whose connections include
 * `connection`: messages, slash commands, components and modals, and one per Gateway event type such as
 * `message_reaction_add`. Every schedule watching one gets its own run, with a `DiscordMessageData`,
 * `DiscordCommandData`, `DiscordComponentData` or `DiscordEventData` as `task.event.data`.
 *
 * @param connection The skill's Discord connection.
 * @returns The triggers, for a skill's `triggers`.
 */
export const discordTriggers = (connection: CredentialSource) =>
  ({
    ...constructEventTriggers(connection),
    /** A message in a channel the bot can read in the server, or only in `config.channel` when the requester sets it. */
    message: {
      description:
        "A message is posted in a channel the bot can read, or in one channel when `channel` is set",
      config: channelConfig,
      event: constructEventSchema<DiscordMessageData>(discordMessageSchema),
      onScheduleActive: watchChannel("message", connection),
    },
    /** A message that mentions the bot, in any channel of the server or only in `config.channel`. */
    mention: {
      description:
        "Someone mentions the bot in a channel it can read, or in one channel when `channel` is set",
      config: channelConfig,
      event: constructEventSchema<DiscordMessageData>(discordMessageSchema),
      onScheduleActive: watchChannel("mention", connection),
    },
    /** A direct message to the bot from the human who added it to the server. */
    directMessage: {
      description:
        "The human who added the bot to the server sends it a direct message",
      config: { type: "object", properties: {} },
      event: constructEventSchema<DiscordMessageData>(discordMessageSchema),
      onScheduleActive: async (_schedule, context) => {
        const { subject } = await readDiscordAccount(context, connection);
        if (subject === undefined) {
          throw new AgentJamError(
            "The schedule's Discord server names no human, so it can't watch their direct messages",
          );
        }

        return {
          eventKeys: [
            constructDiscordKey(directScope, "directMessage", subject),
          ],
        };
      },
    },
    /** The slash command `config.name`, run in the server, or in a direct message by the human who added the bot. */
    command: constructInteractionTrigger<DiscordCommandData>(
      "command",
      "Someone runs the slash command `name` in the server, or the human who added the bot runs it in a direct message",
      connection,
      discordCommandSchema,
    ),
    /** A click or pick on the component `config.customId`, in the server or the human's direct messages. */
    component: constructInteractionTrigger<DiscordComponentData>(
      "component",
      "Someone clicks the button or picks from the select menu `customId` in the server, or the human who added the bot does in a direct message",
      connection,
      discordComponentSchema,
    ),
    /** A submission of the modal `config.customId`, in the server or the human's direct messages. */
    modal: constructInteractionTrigger<DiscordComponentData>(
      "modal",
      "Someone submits the modal `customId` in the server, or the human who added the bot does in a direct message",
      connection,
      discordComponentSchema,
    ),
  }) satisfies Record<string, Trigger>;
