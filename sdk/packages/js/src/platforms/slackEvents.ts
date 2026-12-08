import { z } from "zod";
import type { CredentialSource } from "../connections.js";
import { AgentJamError } from "../errors.js";
import type { SourceEvent } from "../events.js";
import { fitLargestFields, maxEventKeyLength } from "../events.js";
import { constructEventSchema, jsonObjectSchema } from "../inputs.js";
import { truncateSummary } from "../polling.js";
import type {
  JsonObject,
  JsonSchema,
  JsonTrigger,
  TriggerContext,
  TriggerSchedule,
} from "../types.js";

/** An event from Slack's Events API, such as a `message`, as the request's `event` field holds it. */
export type SlackEvent = Record<string, unknown> & {
  type: string;
  subtype?: string;
  channel?: string;
  channel_type?: string;
  user?: string;
  bot_id?: string;
  app_id?: string;
  text?: string;
  ts?: string;
  thread_ts?: string;
  team?: string;
  tokens?: { oauth?: string[]; bot?: string[] };
};

type SlackAuthorization = {
  user_id?: string;
  is_bot?: boolean;
  is_enterprise_install?: boolean;
};

/** @internal An Events API request, as Slack sends it. */
export type SlackRequest = {
  type: string;
  challenge?: string;
  event_id?: string;
  team_id?: string;
  enterprise_id?: string;
  api_app_id?: string;
  authorizations?: SlackAuthorization[];
  event?: SlackEvent;
};

type SlackEventSpec = {
  description: string;
  /** Reads the channel the event happened in, for event types that happen in one. */
  channel?: (event: SlackEvent) => string | undefined;
  /** Reads what names who caused the event, when the event itself doesn't. */
  actor?: (event: SlackEvent) => JsonObject;
};

/** @internal Reads `value` as an object, or an empty one if it isn't. */
export const readObject = (value: unknown): JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : {};

/** @internal Reads the id `value` is, or names as its `id`, as Slack gives users and channels either way. */
export const readId = (value: unknown): string | undefined => {
  if (typeof value === "string") return value;

  const { id } = readObject(value);

  return typeof id === "string" ? id : undefined;
};

/** @internal Reads the id at `path` in what an event or interaction carries. */
export const readField =
  (...path: string[]) =>
  (value: JsonObject) =>
    readId(path.reduce<unknown>((field, key) => readObject(field)[key], value));

const readChannel = readField("channel");

const readItemChannel = readField("item", "channel");

const readChannelId = readField("channel_id");

const readThreadChannel = readField("assistant_thread", "channel_id");

const slackEventTypes = {
  app_home_opened: { description: "Someone opens the app's App Home" },
  assistant_thread_started: {
    description: "Someone starts a thread with the app's AI assistant",
    channel: readThreadChannel,
  },
  assistant_thread_context_changed: {
    description:
      "The channel someone has open beside a thread with the app's AI assistant changes",
    channel: readThreadChannel,
  },
  channel_archive: {
    description: "A public channel is archived",
    channel: readChannel,
  },
  channel_created: {
    description: "A public channel is created",
    channel: readChannel,
  },
  channel_deleted: {
    description: "A public channel is deleted",
    channel: readChannel,
  },
  channel_id_changed: {
    description:
      "A channel's id changes, such as when it moves to another workspace",
    channel: readField("new_channel_id"),
  },
  channel_left: {
    description: "The app is removed from a public channel",
    channel: readChannel,
  },
  channel_rename: {
    description: "A public channel is renamed",
    channel: readChannel,
  },
  channel_shared: {
    description: "A channel the app is in is shared with another workspace",
    channel: readChannel,
  },
  channel_unarchive: {
    description: "A public channel is unarchived",
    channel: readChannel,
  },
  channel_unshared: {
    description:
      "A channel the app is in stops being shared with another workspace",
    channel: readChannel,
  },
  emoji_changed: {
    description: "A custom emoji is added, removed, or renamed",
  },
  file_change: { description: "A file is changed" },
  file_created: { description: "A file is created" },
  file_deleted: { description: "A file is deleted" },
  file_public: { description: "A file is made public" },
  file_shared: {
    description: "A file is shared in a channel the app is in",
    channel: readChannelId,
  },
  file_unshared: { description: "A file is unshared" },
  group_archive: {
    description: "A private channel the app is in is archived",
    channel: readChannel,
  },
  group_deleted: {
    description: "A private channel the app is in is deleted",
    channel: readChannel,
  },
  group_left: {
    description: "The app is removed from a private channel",
    channel: readChannel,
  },
  group_rename: {
    description: "A private channel the app is in is renamed",
    channel: readChannel,
  },
  group_unarchive: {
    description: "A private channel the app is in is unarchived",
    channel: readChannel,
  },
  link_shared: {
    description: "A message shares a link to one of the app's unfurl domains",
    channel: readChannel,
  },
  member_joined_channel: {
    description: "Someone joins a channel the app is in",
    channel: readChannel,
  },
  member_left_channel: {
    description: "Someone leaves a channel the app is in",
    channel: readChannel,
  },
  message_changed: {
    description: "A message is edited in a channel the app is in",
    channel: readChannel,
    actor: (event) => readObject(event.message),
  },
  message_deleted: {
    description: "A message is deleted in a channel the app is in",
    channel: readChannel,
    actor: (event) => readObject(event.previous_message),
  },
  pin_added: {
    description: "An item is pinned in a channel the app is in",
    channel: readChannelId,
  },
  pin_removed: {
    description: "An item is unpinned in a channel the app is in",
    channel: readChannelId,
  },
  reaction_added: {
    description: "Someone adds an emoji reaction to an item the app can see",
    channel: readItemChannel,
  },
  reaction_removed: {
    description:
      "Someone removes an emoji reaction from an item the app can see",
    channel: readItemChannel,
  },
  subteam_created: { description: "A user group is created" },
  subteam_members_changed: {
    description: "The members of a user group change",
  },
  subteam_self_added: { description: "The app is added to a user group" },
  subteam_self_removed: {
    description: "The app is removed from a user group",
  },
  subteam_updated: { description: "A user group is updated" },
  team_domain_change: { description: "The workspace's domain changes" },
  team_join: { description: "Someone joins the workspace" },
  team_rename: { description: "The workspace is renamed" },
  user_change: { description: "A member's data changes" },
  user_huddle_changed: { description: "A member's huddle status changes" },
  user_profile_changed: { description: "A member's profile changes" },
  user_status_changed: { description: "A member's status changes" },
} satisfies Record<string, SlackEventSpec>;

/** A Slack event type `slackTriggers` has a trigger for, or the subtype of a message edit or deletion. */
export type SlackEventName = keyof typeof slackEventTypes;

/** What a schedule's task gets as `task.event.data` when a Slack event type's trigger runs it. */
export type SlackEventData = {
  /** The event's type, or the subtype of a message edit or deletion, such as `reaction_added` or `message_changed`. */
  type: SlackEventName;
  /** Slack's id for the event. */
  eventId: string;
  /** The workspace that installed the app, or its organization for an organization-wide install. */
  account: string;
  channel: string | null;
  /** The user who caused the event, such as the one who reacted or edited the message. */
  user: string | null;
  /** The event as Slack sent it. */
  event: JsonObject;
  /** The fields of `event` left out, largest first, to fit an event's size limit. */
  omitted?: string[];
};

/** @internal The config property that narrows a trigger to one channel. */
export const channelProperty: JsonSchema = {
  type: "string",
  description:
    "The id of the channel to watch, such as C0123ABCD. Leave it out to watch every channel the app is in.",
};

/** @internal The config of a trigger that watches every channel the app is in, or one. */
export const channelConfig: JsonSchema = {
  type: "object",
  properties: { channel: channelProperty },
};

/** @internal Builds the key a Slack event is dispatched under, such as `slack:T1:message:C9`. */
export const constructSlackKey = (
  account: string,
  kind: string,
  scope?: string,
) =>
  scope === undefined
    ? `slack:${account}:${kind}`
    : `slack:${account}:${kind}:${scope}`;

/** @internal Reads the workspace that installed the app, or its organization for an organization-wide install. */
export const readRequestAccount = ({
  authorizations,
  enterprise_id: enterpriseId,
  team_id: teamId,
}: SlackRequest) =>
  authorizations?.[0]?.is_enterprise_install ? enterpriseId : teamId;

/** @internal Whether the app itself sent a message or caused an event, so it doesn't run on its own actions. */
export const isOwnMessage = (
  { api_app_id: appId, authorizations = [] }: SlackRequest,
  { user, bot_id: botId, app_id: senderAppId }: JsonObject,
) =>
  (botId !== undefined && senderAppId === appId) ||
  authorizations.some(
    ({ is_bot: isBot, user_id: userId }) => isBot && userId === user,
  );

/** @internal Reads the account a schedule's Slack connection reaches, refusing a schedule without one. */
export const readSlackAccount = async (
  { account }: TriggerContext,
  connection: CredentialSource,
) => {
  const connected = await account(connection);
  if (!connected) {
    throw new AgentJamError(
      "The schedule has no Slack account connected, so it can't watch Slack",
    );
  }

  return connected;
};

/** @internal Reads the channel a schedule narrows its trigger to, if any. */
export const readScheduleChannel = ({ config }: TriggerSchedule) =>
  typeof config.channel === "string" ? config.channel : undefined;

const eventNames = Object.keys(slackEventTypes) as SlackEventName[];

const isSlackEventName = (name: unknown): name is SlackEventName =>
  typeof name === "string" && Object.hasOwn(slackEventTypes, name);

/** @internal Checks the data of a Slack event type trigger's event. */
export const slackEventSchema = z.object({
  type: z.enum(eventNames),
  eventId: z.string(),
  account: z.string(),
  channel: z.string().nullable(),
  user: z.string().nullable(),
  event: jsonObjectSchema,
  omitted: z.array(z.string()).exactOptional(),
});

const constructEventTrigger = (
  name: SlackEventName,
  connection: CredentialSource,
): JsonTrigger<JsonObject, SlackEventData> => {
  const spec: SlackEventSpec = slackEventTypes[name];

  return {
    description: spec.description,
    event: constructEventSchema<SlackEventData>(slackEventSchema),
    config: spec.channel ? channelConfig : { type: "object", properties: {} },
    onScheduleActive: async (schedule, context) => {
      const { id } = await readSlackAccount(context, connection);
      const channel = spec.channel && readScheduleChannel(schedule);

      return { eventKeys: [constructSlackKey(id, name, channel)] };
    },
  };
};

/** @internal One trigger per Slack event type, each running a schedule on that type, in one channel or all. */
export const constructEventTriggers = (connection: CredentialSource) =>
  Object.fromEntries(
    eventNames.map((name) => [name, constructEventTrigger(name, connection)]),
  ) as Record<SlackEventName, JsonTrigger<JsonObject, SlackEventData>>;

const summarizeEvent = ({ type, user, channel }: SlackEventData) =>
  truncateSummary(
    [`Slack ${type}`, user && ` by ${user}`, channel && ` in ${channel}`]
      .filter(Boolean)
      .join(""),
  );

/** @internal Reads a callback's event under the keys its type's trigger subscribes schedules to. */
export const readTypedEvent = (
  request: SlackRequest,
  event: SlackEvent,
  account: string,
  eventId: string,
): SourceEvent[] => {
  const name = event.type === "message" ? event.subtype : event.type;
  if (!isSlackEventName(name)) return [];

  const spec: SlackEventSpec = slackEventTypes[name];
  const actor = spec.actor?.(event) ?? event;
  if (isOwnMessage(request, actor)) return [];

  const data: SlackEventData = {
    type: name,
    eventId,
    account,
    channel: spec.channel?.(event) ?? null,
    user: readId(actor.user) ?? null,
    event,
  };

  const eventKeys = [
    constructSlackKey(account, name),
    ...(data.channel === null
      ? []
      : [constructSlackKey(account, name, data.channel)]),
  ].filter((key) => key.length <= maxEventKeyLength);

  return [
    {
      type: "event",
      eventKeys,
      event: {
        id: eventId,
        summary: summarizeEvent(data),
        data: fitLargestFields(event, (kept, omitted): SlackEventData => ({
          ...data,
          event: kept,
          ...(omitted.length > 0 && { omitted }),
        })),
      },
    },
  ];
};
