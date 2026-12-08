import { z } from "zod";
import type { CredentialSource } from "../connections.js";
import { AgentJamError } from "../errors.js";
import { constructEventSchema, jsonObjectSchema } from "../inputs.js";
import type { DispatchedEvent, JsonObject, JsonTrigger } from "../types.js";
import {
  constructDiscordKey,
  directScope,
  readConfigText,
  readDiscordAccount,
} from "./discordEvents.js";

/** A slash command someone ran, as the `task.event.data` of a `command` run, whose reply Discord shows as pending. */
export type DiscordCommandData = {
  interactionId: string;
  /** Edits the pending reply through `PATCH /webhooks/{applicationId}/{token}/messages/@original` for 15 minutes. */
  token: string;
  applicationId: string;
  /** The server's id, or null for a command run in a direct message. */
  guildId: string | null;
  channelId: string | null;
  userId: string;
  name: string;
  options: JsonObject[];
};

/**
 * A button clicked, a select menu picked or a modal submitted, as the `task.event.data` of a `component` or `modal`
 * run. Discord shows a modal's reply as pending, and keeps a component's message as it was.
 */
export type DiscordComponentData = {
  interactionId: string;
  /** Edits the reply, or a component's message, through `PATCH /webhooks/{applicationId}/{token}/messages/@original` for 15 minutes. */
  token: string;
  applicationId: string;
  /** The server's id, or null for an interaction in a direct message. */
  guildId: string | null;
  channelId: string | null;
  userId: string;
  /** The `custom_id` the app gave the component or modal. */
  customId: string;
  /** The message holding the component, or null for a modal. */
  messageId: string | null;
  /** Discord's interaction data, with a select menu's `values` or a modal's `components`. */
  data: JsonObject;
};

/** @internal Checks the data of a `command` event. */
export const discordCommandSchema = z.object({
  interactionId: z.string(),
  token: z.string(),
  applicationId: z.string(),
  guildId: z.string().nullable(),
  channelId: z.string().nullable(),
  userId: z.string(),
  name: z.string(),
  options: z.array(jsonObjectSchema),
});

/** @internal Checks the data of a `component` or `modal` event. */
export const discordComponentSchema = z.object({
  interactionId: z.string(),
  token: z.string(),
  applicationId: z.string(),
  guildId: z.string().nullable(),
  channelId: z.string().nullable(),
  userId: z.string(),
  customId: z.string(),
  messageId: z.string().nullable(),
  data: jsonObjectSchema,
});

/** What a Discord interaction key files an interaction under. */
type InteractionKind = "command" | "component" | "modal";

type DiscordUser = { id: string; username: string };

/** @internal An interaction, as Discord's Gateway sends it. */
export type DiscordInteraction = {
  id: string;
  token: string;
  type: number;
  application_id: string;
  guild_id?: string;
  channel_id?: string;
  member?: { user: DiscordUser };
  user?: DiscordUser;
  message?: { id: string };
  data?: JsonObject & {
    name?: string;
    custom_id?: string;
    options?: JsonObject[];
  };
};

/** @internal An interaction read into an event, with how to acknowledge it within Discord's three seconds. */
export type ReadInteraction = {
  event: DispatchedEvent;
  callbackType: number;
  /** What was used, such as `/standup`. */
  subject: string;
};

const interactionTypes = {
  applicationCommand: 2,
  messageComponent: 3,
  modalSubmit: 5,
};

const callbackTypes = { deferredMessage: 5, deferredUpdate: 6 };

const watchedProperties: Record<
  InteractionKind,
  { name: string; description: string; what: string }
> = {
  command: {
    name: "name",
    description:
      "The name of the slash command to run on, without its slash, such as standup.",
    what: "slash command",
  },
  component: {
    name: "customId",
    description:
      "The custom id the app gave the button or select menu, such as approve.",
    what: "component",
  },
  modal: {
    name: "customId",
    description: "The custom id the app gave the modal, such as feedback.",
    what: "modal",
  },
};

const constructInteractionKey = (
  kind: InteractionKind,
  name: string,
  guild: string | undefined,
  user: string,
) =>
  guild === undefined
    ? constructDiscordKey(directScope, kind, `${name}:${user}`)
    : constructDiscordKey(guild, kind, name);

const readCommand = (
  interaction: DiscordInteraction,
  user: DiscordUser,
): ReadInteraction | undefined => {
  const name = interaction.data?.name;
  if (name === undefined) return undefined;

  const guild = interaction.guild_id;
  const data: DiscordCommandData = {
    interactionId: interaction.id,
    token: interaction.token,
    applicationId: interaction.application_id,
    guildId: guild ?? null,
    channelId: interaction.channel_id ?? null,
    userId: user.id,
    name,
    options: interaction.data?.options ?? [],
  };

  return {
    event: {
      id: interaction.id,
      eventKeys: [constructInteractionKey("command", name, guild, user.id)],
      summary: `${user.username} ran /${name}`,
      data,
    },
    callbackType: callbackTypes.deferredMessage,
    subject: `/${name}`,
  };
};

const readComponent = (
  kind: "component" | "modal",
  interaction: DiscordInteraction,
  user: DiscordUser,
): ReadInteraction | undefined => {
  const customId = interaction.data?.custom_id;
  if (customId === undefined) return undefined;

  const guild = interaction.guild_id;
  const data: DiscordComponentData = {
    interactionId: interaction.id,
    token: interaction.token,
    applicationId: interaction.application_id,
    guildId: guild ?? null,
    channelId: interaction.channel_id ?? null,
    userId: user.id,
    customId,
    messageId: interaction.message?.id ?? null,
    data: interaction.data ?? {},
  };

  return {
    event: {
      id: interaction.id,
      eventKeys: [constructInteractionKey(kind, customId, guild, user.id)],
      summary: `${user.username} used the ${kind} ${customId}`,
      data,
    },
    callbackType:
      kind === "component"
        ? callbackTypes.deferredUpdate
        : callbackTypes.deferredMessage,
    subject: `the ${kind} ${customId}`,
  };
};

/** @internal Reads a slash command, component or modal interaction under the keys its trigger subscribes to. */
export const readInteraction = (
  interaction: DiscordInteraction,
): ReadInteraction | undefined => {
  const user = interaction.member?.user ?? interaction.user;
  if (!user) return undefined;

  switch (interaction.type) {
    case interactionTypes.applicationCommand:
      return readCommand(interaction, user);

    case interactionTypes.messageComponent:
      return readComponent("component", interaction, user);

    case interactionTypes.modalSubmit:
      return readComponent("modal", interaction, user);

    default:
      return undefined;
  }
};

/** @internal A trigger running a schedule on the interaction its config names, in the server or the human's direct messages. */
export const constructInteractionTrigger = <
  Data extends DiscordCommandData | DiscordComponentData,
>(
  kind: InteractionKind,
  description: string,
  connection: CredentialSource,
  event: z.ZodType<Data>,
): JsonTrigger<JsonObject, Data> => {
  const property = watchedProperties[kind];

  return {
    description,
    event: constructEventSchema(event),
    config: {
      type: "object",
      properties: {
        [property.name]: { type: "string", description: property.description },
      },
      required: [property.name],
    },
    onScheduleActive: async (schedule, context) => {
      const { id, subject } = await readDiscordAccount(context, connection);
      const name = readConfigText(schedule, property.name);
      if (name === undefined) {
        throw new AgentJamError(
          `The schedule names no ${property.what}, so set \`${property.name}\` in its config`,
        );
      }

      const direct =
        subject === undefined
          ? []
          : [constructDiscordKey(directScope, kind, `${name}:${subject}`)];

      return { eventKeys: [constructDiscordKey(id, kind, name), ...direct] };
    },
  };
};
