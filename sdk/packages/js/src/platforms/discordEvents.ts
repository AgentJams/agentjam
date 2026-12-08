import { z } from "zod";
import type { CredentialSource } from "../connections.js";
import { AgentJamError } from "../errors.js";
import { fitLargestFields, maxEventKeyLength } from "../events.js";
import { constructEventSchema, jsonObjectSchema } from "../inputs.js";
import { truncateSummary } from "../polling.js";
import type {
  DispatchedEvent,
  JsonObject,
  JsonSchema,
  JsonTrigger,
  TriggerContext,
  TriggerSchedule,
} from "../types.js";

type FieldReader = (event: JsonObject) => string | undefined;

type DiscordEventSpec = {
  description: string;
  /** Reads the channel the event happened in, for event types that happen in one. */
  channel?: FieldReader;
  /** Reads the user who caused the event, or who it's about. */
  user?: FieldReader;
  /** Reads the server the event happened in, when it isn't the event's `guild_id`. */
  guild?: FieldReader;
};

/** @internal Reads `value` as an object, or an empty one if it isn't. */
export const readObject = (value: unknown): JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : {};

/** @internal Reads the text at `path` in a Discord event. */
export const readField =
  (...path: string[]): FieldReader =>
  (event) => {
    const value = path.reduce<unknown>(
      (field, key) => readObject(field)[key],
      event,
    );

    return typeof value === "string" ? value : undefined;
  };

const readChannel = readField("channel_id");

const readUser = readField("user_id");

const readMemberUser = readField("user", "id");

const readCreator = readField("creator_id");

const readId = readField("id");

const discordEventTypes = {
  message_update: {
    description: "A message is edited in a channel the bot can read",
    channel: readChannel,
    user: readField("author", "id"),
  },
  message_delete: {
    description: "A message is deleted in a channel the bot can read",
    channel: readChannel,
  },
  message_delete_bulk: {
    description: "Messages are deleted in bulk in a channel the bot can read",
    channel: readChannel,
  },
  message_reaction_add: {
    description: "Someone adds a reaction to a message",
    channel: readChannel,
    user: readUser,
  },
  message_reaction_remove: {
    description: "Someone removes a reaction from a message",
    channel: readChannel,
    user: readUser,
  },
  message_reaction_remove_all: {
    description: "Every reaction is removed from a message",
    channel: readChannel,
  },
  message_reaction_remove_emoji: {
    description: "Every reaction of one emoji is removed from a message",
    channel: readChannel,
  },
  message_poll_vote_add: {
    description: "Someone votes in a poll",
    channel: readChannel,
    user: readUser,
  },
  message_poll_vote_remove: {
    description: "Someone takes back a vote in a poll",
    channel: readChannel,
    user: readUser,
  },
  channel_create: { description: "A channel is created", channel: readId },
  channel_update: { description: "A channel is updated", channel: readId },
  channel_delete: { description: "A channel is deleted", channel: readId },
  channel_pins_update: {
    description: "A message is pinned or unpinned",
    channel: readChannel,
  },
  thread_create: {
    description: "A thread is created, or the bot is added to one",
    channel: readField("parent_id"),
    user: readField("owner_id"),
  },
  thread_update: {
    description: "A thread is updated",
    channel: readField("parent_id"),
  },
  thread_delete: {
    description: "A thread is deleted",
    channel: readField("parent_id"),
  },
  guild_update: { description: "The server is updated", guild: readId },
  guild_member_add: {
    description:
      "Someone joins the server. Needs the privileged `guildMembers` intent",
    user: readMemberUser,
  },
  guild_member_update: {
    description:
      "A member of the server is updated, such as their roles. Needs the privileged `guildMembers` intent",
    user: readMemberUser,
  },
  guild_member_remove: {
    description:
      "Someone leaves or is removed from the server. Needs the privileged `guildMembers` intent",
    user: readMemberUser,
  },
  guild_ban_add: {
    description: "Someone is banned from the server",
    user: readMemberUser,
  },
  guild_ban_remove: {
    description: "Someone is unbanned from the server",
    user: readMemberUser,
  },
  guild_audit_log_entry_create: {
    description:
      "An entry is added to the server's audit log. Needs the bot to have the View Audit Log permission",
    user: readUser,
  },
  guild_role_create: { description: "A role is created" },
  guild_role_update: { description: "A role is updated" },
  guild_role_delete: { description: "A role is deleted" },
  guild_emojis_update: { description: "The server's emojis change" },
  guild_stickers_update: { description: "The server's stickers change" },
  guild_scheduled_event_create: {
    description: "A scheduled event is created",
    channel: readChannel,
    user: readCreator,
  },
  guild_scheduled_event_update: {
    description: "A scheduled event is updated",
    channel: readChannel,
    user: readCreator,
  },
  guild_scheduled_event_delete: {
    description: "A scheduled event is deleted",
    channel: readChannel,
    user: readCreator,
  },
  guild_scheduled_event_user_add: {
    description: "Someone signs up for a scheduled event",
    user: readUser,
  },
  guild_scheduled_event_user_remove: {
    description: "Someone backs out of a scheduled event",
    user: readUser,
  },
  invite_create: {
    description: "An invite to the server is created",
    channel: readChannel,
    user: readField("inviter", "id"),
  },
  invite_delete: {
    description: "An invite to the server is deleted",
    channel: readChannel,
  },
  voice_state_update: {
    description: "Someone joins, leaves, or moves between voice channels",
    channel: readChannel,
    user: readUser,
  },
  stage_instance_create: {
    description: "A stage starts",
    channel: readChannel,
  },
  stage_instance_update: {
    description: "A stage is updated",
    channel: readChannel,
  },
  stage_instance_delete: {
    description: "A stage ends",
    channel: readChannel,
  },
  webhooks_update: {
    description: "A channel's webhooks change",
    channel: readChannel,
  },
  integration_create: { description: "An integration is added to the server" },
  integration_update: { description: "An integration is updated" },
  integration_delete: {
    description: "An integration is removed from the server",
  },
  auto_moderation_rule_create: {
    description: "An AutoMod rule is created",
    user: readCreator,
  },
  auto_moderation_rule_update: {
    description: "An AutoMod rule is updated",
    user: readCreator,
  },
  auto_moderation_rule_delete: {
    description: "An AutoMod rule is deleted",
    user: readCreator,
  },
  auto_moderation_action_execution: {
    description: "AutoMod acts on a message, such as by blocking it",
    channel: readChannel,
    user: readUser,
  },
} satisfies Record<string, DiscordEventSpec>;

/** A Gateway event `discordTriggers` has a trigger for, as its lowercased name, such as `message_reaction_add`. */
export type DiscordEventName = keyof typeof discordEventTypes;

/** What a schedule's task gets as `task.event.data` when a Discord event type's trigger runs it. */
export type DiscordEventData = {
  type: DiscordEventName;
  guildId: string;
  /** The channel the event happened in, or a thread's parent channel. */
  channelId: string | null;
  /** The user who caused the event, or who it's about, such as the member who joined. */
  userId: string | null;
  /** The event's fields as Discord sent them. */
  event: JsonObject;
  /** The fields of `event` left out, largest first, to fit an event's size limit. */
  omitted?: string[];
};

/** @internal What the Gateway knows of an event besides its fields. */
export type GatewayDelivery = {
  /** Identifies the event, which the Gateway's session and sequence number make unique. */
  id: string;
  botUserId: string;
};

/** @internal Discord's name for the scope of direct messages, which belong to no server. */
export const directScope = "@me";

/** @internal Files a Discord event under the server or `directScope` it happened in. */
export const constructDiscordKey = (
  scope: string,
  kind: string,
  detail?: string,
) =>
  detail === undefined
    ? `discord:${scope}:${kind}`
    : `discord:${scope}:${kind}:${detail}`;

/** @internal The config property that narrows a trigger to one channel. */
export const channelProperty: JsonSchema = {
  type: "string",
  description:
    "The id of the channel to watch, such as 1234567890. Leave it out to watch every channel the bot can read.",
};

/** @internal Reads the server a schedule's Discord connection reaches, refusing a schedule without one. */
export const readDiscordAccount = async (
  { account }: TriggerContext,
  connection: CredentialSource,
) => {
  const connected = await account(connection);
  if (!connected) {
    throw new AgentJamError(
      "The schedule has no Discord server connected, so it can't watch Discord",
    );
  }

  return connected;
};

/** @internal Reads the text a schedule's config holds under `key`. */
export const readConfigText = ({ config }: TriggerSchedule, key: string) =>
  typeof config[key] === "string" ? config[key] : undefined;

const eventNames = Object.keys(discordEventTypes) as DiscordEventName[];

const isDiscordEventName = (name: string): name is DiscordEventName =>
  Object.hasOwn(discordEventTypes, name);

/** @internal Checks the data of a Discord event type trigger's event. */
export const discordEventSchema = z.object({
  type: z.enum(eventNames),
  guildId: z.string(),
  channelId: z.string().nullable(),
  userId: z.string().nullable(),
  event: jsonObjectSchema,
  omitted: z.array(z.string()).exactOptional(),
});

const constructEventTrigger = (
  name: DiscordEventName,
  connection: CredentialSource,
): JsonTrigger<JsonObject, DiscordEventData> => {
  const spec: DiscordEventSpec = discordEventTypes[name];

  return {
    description: spec.description,
    event: constructEventSchema<DiscordEventData>(discordEventSchema),
    config: {
      type: "object",
      properties: spec.channel ? { channel: channelProperty } : {},
    },
    onScheduleActive: async (schedule, context) => {
      const { id } = await readDiscordAccount(context, connection);
      const channel = spec.channel && readConfigText(schedule, "channel");

      return { eventKeys: [constructDiscordKey(id, name, channel)] };
    },
  };
};

/** @internal One trigger per Discord Gateway event type, each running a schedule on that type in its server. */
export const constructEventTriggers = (connection: CredentialSource) =>
  Object.fromEntries(
    eventNames.map((name) => [name, constructEventTrigger(name, connection)]),
  ) as Record<DiscordEventName, JsonTrigger<JsonObject, DiscordEventData>>;

const summarizeEvent = ({ type, userId, channelId }: DiscordEventData) =>
  truncateSummary(
    [
      `Discord ${type}`,
      userId && ` by ${userId}`,
      channelId && ` in ${channelId}`,
    ]
      .filter(Boolean)
      .join(""),
  );

/** @internal Reads a Gateway dispatch of `type` under the keys its trigger subscribes schedules to. */
export const readGatewayEvent = (
  type: string,
  fields: unknown,
  { id, botUserId }: GatewayDelivery,
): DispatchedEvent[] => {
  const name = type.toLowerCase();
  if (!isDiscordEventName(name)) return [];

  const spec: DiscordEventSpec = discordEventTypes[name];
  const event = readObject(fields);
  const guild = (spec.guild ?? readField("guild_id"))(event);
  const user = spec.user?.(event);
  if (guild === undefined || user === botUserId) return [];

  const data: DiscordEventData = {
    type: name,
    guildId: guild,
    channelId: spec.channel?.(event) ?? null,
    userId: user ?? null,
    event,
  };

  const eventKeys = [
    constructDiscordKey(guild, name),
    ...(data.channelId === null
      ? []
      : [constructDiscordKey(guild, name, data.channelId)]),
  ].filter((key) => key.length <= maxEventKeyLength);

  return [
    {
      id,
      eventKeys,
      summary: summarizeEvent(data),
      data: fitLargestFields(event, (kept, omitted): DiscordEventData => ({
        ...data,
        event: kept,
        ...(omitted.length > 0 && { omitted }),
      })),
    },
  ];
};
