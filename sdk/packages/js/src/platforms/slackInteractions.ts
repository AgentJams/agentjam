import { z } from "zod";
import type { CredentialSource } from "../connections.js";
import { AgentJamError } from "../errors.js";
import type { SourceEvent } from "../events.js";
import {
  fitLargestFields,
  maxEventKeyLength,
  maxEventKeys,
} from "../events.js";
import { constructEventSchema, jsonObjectSchema } from "../inputs.js";
import { truncateSummary } from "../polling.js";
import type { JsonObject, JsonTrigger, TriggerSchedule } from "../types.js";
import {
  channelProperty,
  constructSlackKey,
  readField,
  readId,
  readObject,
  readScheduleChannel,
  readSlackAccount,
} from "./slackEvents.js";

type SlackInteractionSpec = {
  description: string;
  /** The config property naming what a schedule watches, such as one slash command. */
  property: { name: string; description: string };
  readNames: (payload: JsonObject) => (string | undefined)[];
  readChannel?: (payload: JsonObject) => string | undefined;
  readAccount: (payload: JsonObject) => string | undefined;
  readUser: (payload: JsonObject) => string | undefined;
};

const callbackProperty = {
  name: "callbackId",
  description: "The callback id the app gave it, such as feedback.",
};

const fromPayload = {
  readAccount: (payload: JsonObject) =>
    readId(
      payload.is_enterprise_install === true
        ? payload.enterprise
        : payload.team,
    ),
  readUser: readField("user"),
};

const slackInteractions = {
  command: {
    description:
      "Someone runs one of the app's slash commands, in any channel or in one when `channel` is set",
    property: {
      name: "command",
      description: "The slash command to watch, such as /deploy.",
    },
    readNames: (form) => [readField("command")(form)],
    readChannel: readField("channel_id"),
    readAccount: (form) =>
      readField(
        form.is_enterprise_install === "true" ? "enterprise_id" : "team_id",
      )(form),
    readUser: readField("user_id"),
  },
  block_actions: {
    description:
      "Someone clicks a button or picks an option in one of the app's messages or views",
    property: {
      name: "actionId",
      description: "The action id of the element to watch, such as approve.",
    },
    readNames: ({ actions }) =>
      (Array.isArray(actions) ? actions : []).map((action) =>
        readField("action_id")(readObject(action)),
      ),
    readChannel: (payload) =>
      readField("channel", "id")(payload) ??
      readField("container", "channel_id")(payload),
    ...fromPayload,
  },
  view_submission: {
    description: "Someone submits one of the app's modals",
    property: callbackProperty,
    readNames: (payload) => [readField("view", "callback_id")(payload)],
    ...fromPayload,
  },
  shortcut: {
    description: "Someone runs one of the app's global shortcuts",
    property: callbackProperty,
    readNames: (payload) => [readField("callback_id")(payload)],
    ...fromPayload,
  },
  message_action: {
    description: "Someone runs one of the app's message shortcuts on a message",
    property: callbackProperty,
    readNames: (payload) => [readField("callback_id")(payload)],
    readChannel: readField("channel", "id"),
    ...fromPayload,
  },
} satisfies Record<string, SlackInteractionSpec>;

/** A Slack interaction `slackTriggers` has a trigger for, such as a slash `command`. */
export type SlackInteractionType = keyof typeof slackInteractions;

/** What a schedule's task gets as `task.event.data` when a Slack interaction's trigger runs it. */
export type SlackInteractionData = {
  type: SlackInteractionType;
  /** The slash command, action id or callback id the interaction is filed under, such as `/deploy`. */
  name: string;
  /** The workspace that installed the app, or its organization for an organization-wide install. */
  account: string;
  channel: string | null;
  /** The user who interacted. */
  user: string | null;
  /** Opens a modal in reply with `views.open`, within 3 seconds of the interaction. */
  triggerId: string;
  /** Posts replies where the interaction happened for 30 minutes, when Slack gives one. */
  responseUrl: string | null;
  /** The interaction as Slack sent it, with a slash command's form fields as an object. */
  payload: JsonObject;
  /** The fields of `payload` left out, largest first, to fit an event's size limit. */
  omitted?: string[];
};

const interactionTypes = Object.keys(
  slackInteractions,
) as SlackInteractionType[];

const isInteractionType = (type: unknown): type is SlackInteractionType =>
  typeof type === "string" && Object.hasOwn(slackInteractions, type);

/** @internal Checks the data of a Slack interaction trigger's event. */
export const slackInteractionSchema = z.object({
  type: z.enum(interactionTypes),
  name: z.string(),
  account: z.string(),
  channel: z.string().nullable(),
  user: z.string().nullable(),
  triggerId: z.string(),
  responseUrl: z.string().nullable(),
  payload: jsonObjectSchema,
  omitted: z.array(z.string()).exactOptional(),
});

const readWatchedName = (
  { config, trigger }: TriggerSchedule,
  property: string,
) => {
  const name = config[property];
  if (typeof name !== "string") {
    throw new AgentJamError(
      `The ${trigger} trigger needs \`${property}\` to know what to watch`,
    );
  }

  return name;
};

const constructInteractionTrigger = (
  type: SlackInteractionType,
  connection: CredentialSource,
): JsonTrigger<JsonObject, SlackInteractionData> => {
  const spec: SlackInteractionSpec = slackInteractions[type];
  const { name: property, description } = spec.property;

  return {
    description: spec.description,
    event: constructEventSchema<SlackInteractionData>(slackInteractionSchema),
    config: {
      type: "object",
      properties: {
        [property]: { type: "string", description },
        ...(spec.readChannel && { channel: channelProperty }),
      },
      required: [property],
    },
    onScheduleActive: async (schedule, context) => {
      const { id } = await readSlackAccount(context, connection);
      const name = readWatchedName(schedule, property);
      const channel = spec.readChannel && readScheduleChannel(schedule);
      const scope = channel === undefined ? name : `${name}:${channel}`;

      return { eventKeys: [constructSlackKey(id, type, scope)] };
    },
  };
};

/** @internal One trigger per Slack interaction, each running a schedule when someone uses what it names. */
export const constructInteractionTriggers = (connection: CredentialSource) =>
  Object.fromEntries(
    interactionTypes.map((type) => [
      type,
      constructInteractionTrigger(type, connection),
    ]),
  ) as Record<
    SlackInteractionType,
    JsonTrigger<JsonObject, SlackInteractionData>
  >;

const summarizeInteraction = ({
  type,
  name,
  user,
  channel,
}: SlackInteractionData) =>
  truncateSummary(
    [
      `Slack ${type} ${name}`,
      user && ` by ${user}`,
      channel && ` in ${channel}`,
    ]
      .filter(Boolean)
      .join(""),
  );

const readInteraction = (
  type: SlackInteractionType,
  payload: JsonObject,
): SourceEvent[] => {
  const spec: SlackInteractionSpec = slackInteractions[type];
  const account = spec.readAccount(payload);
  const triggerId = readField("trigger_id")(payload);
  const names = spec
    .readNames(payload)
    .filter((name): name is string => Boolean(name));

  const [name] = names;
  if (account === undefined || triggerId === undefined || !name) return [];

  const channel = spec.readChannel?.(payload);
  const data: SlackInteractionData = {
    type,
    name,
    account,
    channel: channel ?? null,
    user: spec.readUser(payload) ?? null,
    triggerId,
    responseUrl: readField("response_url")(payload) ?? null,
    payload,
  };

  const eventKeys = names
    .flatMap((watched) => [
      constructSlackKey(account, type, watched),
      ...(channel === undefined
        ? []
        : [constructSlackKey(account, type, `${watched}:${channel}`)]),
    ])
    .filter((key) => key.length <= maxEventKeyLength)
    .slice(0, maxEventKeys);

  return [
    {
      type: "event",
      eventKeys,
      event: {
        id: triggerId,
        summary: summarizeInteraction(data),
        data: fitLargestFields(
          payload,
          (kept, omitted): SlackInteractionData => ({
            ...data,
            payload: kept,
            ...(omitted.length > 0 && { omitted }),
          }),
        ),
      },
    },
  ];
};

/** @internal Reads the form Slack posts for a slash command or an interaction, such as a button click. */
export const readInteractions = (body: string): SourceEvent[] => {
  const form = new URLSearchParams(body);
  const payload = form.get("payload");
  if (payload === null) {
    return form.has("command")
      ? readInteraction("command", Object.fromEntries(form))
      : [];
  }

  const interaction = readObject(JSON.parse(payload));
  const { type } = interaction;

  return isInteractionType(type) && type !== "command"
    ? readInteraction(type, interaction)
    : [];
};
