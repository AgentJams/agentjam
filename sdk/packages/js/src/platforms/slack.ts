import { createHmac, timingSafeEqual } from "node:crypto";
import type {
  CredentialSource,
  OAuthConnection,
  OAuthPresetOptions,
} from "../connections.js";
import { AgentJamError } from "../errors.js";
import type { EventSource, SourceEvent } from "../events.js";
import { readSourceRequest } from "../events.js";
import type {
  Account,
  OAuthProfile,
  ParsedTokens,
  TokenResponse,
  Tokens,
} from "../providers.js";
import { constructStandardProfile, parseStandardToken } from "../providers.js";
import type { JsonObject, Trigger } from "../types.js";
import { constructOAuthPreset } from "./presets.js";
import type { SlackEvent, SlackRequest } from "./slackEvents.js";
import {
  channelConfig,
  constructEventTriggers,
  constructSlackKey,
  isOwnMessage,
  readRequestAccount,
  readScheduleChannel,
  readSlackAccount,
  readTypedEvent,
} from "./slackEvents.js";
import {
  constructInteractionTriggers,
  readInteractions,
} from "./slackInteractions.js";

const slackIcon = `<svg viewBox="0 0 127 127"><path fill="#E01E5A" d="M27.2 80c0 7.3-5.9 13.2-13.2 13.2C6.7 93.2.8 87.3.8 80c0-7.3 5.9-13.2 13.2-13.2h13.2V80zm6.6 0c0-7.3 5.9-13.2 13.2-13.2 7.3 0 13.2 5.9 13.2 13.2v33c0 7.3-5.9 13.2-13.2 13.2-7.3 0-13.2-5.9-13.2-13.2V80z"/><path fill="#36C5F0" d="M47 27c-7.3 0-13.2-5.9-13.2-13.2C33.8 6.5 39.7.6 47 .6c7.3 0 13.2 5.9 13.2 13.2V27H47zm0 6.7c7.3 0 13.2 5.9 13.2 13.2 0 7.3-5.9 13.2-13.2 13.2H13.9C6.6 60.1.7 54.2.7 46.9c0-7.3 5.9-13.2 13.2-13.2H47z"/><path fill="#2EB67D" d="M99.9 46.9c0-7.3 5.9-13.2 13.2-13.2 7.3 0 13.2 5.9 13.2 13.2 0 7.3-5.9 13.2-13.2 13.2H99.9V46.9zm-6.6 0c0 7.3-5.9 13.2-13.2 13.2-7.3 0-13.2-5.9-13.2-13.2V13.8C66.9 6.5 72.8.6 80.1.6c7.3 0 13.2 5.9 13.2 13.2v33.1z"/><path fill="#ECB22E" d="M80.1 99.8c7.3 0 13.2 5.9 13.2 13.2 0 7.3-5.9 13.2-13.2 13.2-7.3 0-13.2-5.9-13.2-13.2V99.8h13.2zm0-6.6c-7.3 0-13.2-5.9-13.2-13.2 0-7.3 5.9-13.2 13.2-13.2h33.1c7.3 0 13.2 5.9 13.2 13.2 0 7.3-5.9 13.2-13.2 13.2H80.1z"/></svg>`;

export type {
  SlackEvent,
  SlackEventData,
  SlackEventName,
} from "./slackEvents.js";
export type {
  SlackInteractionData,
  SlackInteractionType,
} from "./slackInteractions.js";

/** Options for `slackConnection()`. */
export type SlackConnectionOptions = OAuthPresetOptions & {
  /** The scopes to request for the shared `bot` token and for each human's `user` token. */
  scopes: { bot?: string[]; user?: string[] };
};

/** Options for `slackEvents()`. */
export type SlackEventsOptions = {
  /** The signing secret on the Slack app's Basic Information page, which proves a request came from Slack. */
  signingSecret: string;
  /**
   * Assigns event keys to the Slack event types `slackTriggers` don't watch, such as `reaction_added`, given the
   * id of the workspace or organization that installed the app. Returning no keys drops the event.
   */
  map?: (event: SlackEvent, account: string) => string[];
};

type SlackKind = "message" | "mention" | "directMessage";

const slackEndpoints = {
  authorize: "https://slack.com/oauth/v2/authorize",
  token: "https://slack.com/api/oauth.v2.access",
  revoke: "https://slack.com/api/auth.revoke",
};

const signatureMaxAgeSeconds = 5 * 60;

const ignoredSubtypes = new Set(["message_changed", "message_deleted"]);

const readObject = (value: unknown): TokenResponse =>
  typeof value === "object" && value !== null ? (value as TokenResponse) : {};

const readText = (body: TokenResponse, key: string) => {
  const value = body[key];

  return typeof value === "string" ? value : undefined;
};

const splitScopes = (scope: string | undefined) =>
  scope?.split(",").filter(Boolean) ?? [];

const parseSlackAccount = (body: TokenResponse): Account | undefined => {
  const team = readObject(body.team);
  const enterprise = readObject(body.enterprise);
  const id =
    body.is_enterprise_install === true
      ? readText(enterprise, "id")
      : (readText(team, "id") ?? readText(enterprise, "id"));

  if (id === undefined) return undefined;

  const subject = readText(readObject(body.authed_user), "id");
  const name = readText(team, "name") ?? readText(enterprise, "name");
  const botUserId = readText(body, "bot_user_id");
  const appId = readText(body, "app_id");

  return {
    id,
    ...(subject === undefined ? {} : { subject }),
    ...(name === undefined ? {} : { name }),
    details: {
      ...(botUserId === undefined ? {} : { botUserId }),
      ...(appId === undefined ? {} : { appId }),
    },
  };
};

// WARNING: refreshing a user token answers with it at the top level, where a code exchange puts the bot token.
const parseSlackTokens = (
  body: TokenResponse,
  previous?: Record<string, Tokens>,
): ParsedTokens => {
  if (body.token_type === "user") {
    return {
      tokens: { user: parseStandardToken(body, previous?.user) },
      scopes: { user: splitScopes(readText(body, "scope")) },
    };
  }

  const user = readObject(body.authed_user);
  const issued = {
    ...(readText(body, "access_token") === undefined
      ? {}
      : { bot: parseStandardToken(body, previous?.bot) }),
    ...(readText(user, "access_token") === undefined
      ? {}
      : { user: parseStandardToken(user, previous?.user) }),
  };

  if (Object.keys(issued).length === 0) {
    throw new AgentJamError("Slack's token response has no bot or user token");
  }

  const account = parseSlackAccount(body);

  return {
    tokens: issued,
    scopes: {
      ...(issued.bot && { bot: splitScopes(readText(body, "scope")) }),
      ...(issued.user && { user: splitScopes(readText(user, "scope")) }),
    },
    ...(account === undefined ? {} : { account }),
  };
};

/**
 * How to run Slack's OAuth v2 flow, which `slackConnection()` uses. It requests the `bot`
 * token's scopes as `scope` and the `user` token's as `user_scope`, and reads the workspace as the account, with
 * the human who installed the app as its `subject`. The bot token is shared by everyone who connects the same
 * workspace. Spread it to adjust a hook, such as `{ ...slackProfile, pkce: true }`.
 */
export const slackProfile: OAuthProfile = {
  ...constructStandardProfile(slackEndpoints),
  pkce: false,
  defaultToken: "bot",
  sharedTokens: ["bot"],
  lostGrantErrors: ["invalid_refresh_token", "token_revoked"],
  constructAuthorizeParams: ({ bot = [], user = [] }) => ({
    scope: bot.join(","),
    ...(user.length > 0 && { user_scope: user.join(",") }),
  }),
  parseTokens: parseSlackTokens,
  readError: (response, body) => {
    if (body.ok === false) return { code: String(body.error) };

    return response.ok ? undefined : { code: `status ${response.status}` };
  },
  revokeTokens: async ({ accessToken }) => {
    const response = await fetch(slackEndpoints.revoke, {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}` },
    });

    const body = readObject(await response.json());
    if (body.ok !== true) {
      throw new AgentJamError(
        `Slack refused to revoke the token: ${readText(body, "error") ?? `status ${response.status}`}`,
      );
    }
  },
};

/**
 * Connects a skill to the Slack workspace a human installs the app in, with the `bot` token everyone who connects the
 * workspace shares, and the `user` token of each human. The client settings left out are read from `SLACK_CLIENT_ID`,
 * `SLACK_CLIENT_SECRET` and `SLACK_REDIRECT_URI`.
 *
 * @param options The scopes to request for each token, such as `{ bot: ["chat:write"] }`.
 * @returns A connection to list in a skill's `connections`.
 * @throws {AgentJamError} If a client setting is neither passed nor set in the environment.
 */
export const slackConnection = ({
  scopes: { bot = [], user = [] },
  ...options
}: SlackConnectionOptions): OAuthConnection<"bot" | "user"> =>
  constructOAuthPreset(
    {
      provider: "slack",
      profile: slackProfile,
      prefix: "SLACK",
      label: "Slack",
      icon: slackIcon,
    },
    { ...options, scopes: { bot, user } },
  );

const isSigned = (secret: string, headers: Headers, body: string) => {
  const timestamp = headers.get("x-slack-request-timestamp") ?? "";
  const age = Math.abs(Date.now() / 1000 - Number(timestamp));
  if (!Number.isFinite(age) || age > signatureMaxAgeSeconds) return false;

  const digest = createHmac("sha256", secret)
    .update(`v0:${timestamp}:${body}`)
    .digest("hex");

  const expected = Buffer.from(`v0=${digest}`);
  const signature = Buffer.from(headers.get("x-slack-signature") ?? "");

  return (
    signature.length === expected.length && timingSafeEqual(signature, expected)
  );
};

const kindOf = ({ type, channel_type: channelType }: SlackEvent) => {
  if (type === "app_mention") return "mention";
  if (type !== "message") return undefined;

  return channelType === "im" ? "directMessage" : "message";
};

const summarizeMessage = (kind: SlackKind, { user, channel }: SlackEvent) => {
  switch (kind) {
    case "message":
      return `New Slack message from ${user} in ${channel}`;

    case "mention":
      return `${user} mentioned the app in ${channel}`;

    case "directMessage":
      return `Direct message from ${user}`;

    default: {
      const unknown: never = kind;
      throw new AgentJamError(`Unknown Slack event kind: ${String(unknown)}`);
    }
  }
};

const constructMessageData = (event: SlackEvent, team?: string): JsonObject => {
  const fields = {
    channel: event.channel,
    ts: event.ts,
    thread_ts: event.thread_ts,
    user: event.user,
    text: event.text,
    team: event.team ?? team,
  };

  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  );
};

const readMessage = (
  request: SlackRequest,
  event: SlackEvent,
  account: string,
  kind: SlackKind,
) => {
  if (isOwnMessage(request, event)) return undefined;
  if (event.subtype !== undefined && ignoredSubtypes.has(event.subtype)) {
    return undefined;
  }

  const eventKeys =
    kind === "directMessage"
      ? [constructSlackKey(account, kind, event.user)]
      : [
          constructSlackKey(account, kind, event.channel),
          constructSlackKey(account, kind),
        ];

  return {
    eventKeys,
    summary: summarizeMessage(kind, event),
    data: constructMessageData(event, request.team_id),
  };
};

const readRevocations = (
  account: string,
  { type, tokens }: SlackEvent,
): SourceEvent[] => {
  const revoked = { type: "revoked", provider: "slack", id: account } as const;
  if (type === "app_uninstalled") {
    return [{ ...revoked, reason: "The workspace uninstalled the Slack app" }];
  }

  if ((tokens?.bot ?? []).length > 0) {
    return [{ ...revoked, reason: "Slack revoked the app's bot token" }];
  }

  return (tokens?.oauth ?? []).map((subject) => ({
    ...revoked,
    subject,
    reason: "The human revoked the Slack app's access",
  }));
};

const readEvents = (
  request: SlackRequest,
  map: SlackEventsOptions["map"],
): SourceEvent[] => {
  const { event, event_id: id } = request;
  const account = readRequestAccount(request);
  if (!event || id === undefined || account === undefined) return [];

  if (event.type === "app_uninstalled" || event.type === "tokens_revoked") {
    return readRevocations(account, event);
  }

  const kind = kindOf(event);
  const read = kind
    ? readMessage(request, event, account, kind)
    : {
        eventKeys: map?.(event, account) ?? [],
        summary: `Slack ${event.type} event`,
        data: event,
      };

  const typed = readTypedEvent(request, event, account, id);
  if (!read || read.eventKeys.length === 0) return typed;

  const { eventKeys, summary, data } = read;

  return [{ type: "event", eventKeys, event: { id, summary, data } }, ...typed];
};

const isFormEncoded = (headers: Headers) =>
  headers
    .get("content-type")
    ?.startsWith("application/x-www-form-urlencoded") ?? false;

/**
 * Reads Slack's requests, for `agent.receiveEvents()` at the app's Events API, interactivity and slash command
 * Request URLs, which can share one. It verifies each request's signature, answers Slack's URL check, and reads
 * events and interactions under the keys `slackTriggers` subscribe to, leaving out the app's own actions. It
 * reports an uninstall or revoked tokens as revoked accounts.
 *
 * @param options The app's signing secret, and keys for event types `slackTriggers` don't watch.
 * @returns An event source for Slack's requests.
 */
export const slackEvents = ({
  signingSecret,
  map,
}: SlackEventsOptions): EventSource => ({
  receive: async (request) => {
    const { headers, body } = await readSourceRequest(request);
    if (!isSigned(signingSecret, headers, body)) {
      return {
        response: { status: 401, body: "Invalid Slack signature" },
        events: [],
      };
    }

    if (isFormEncoded(headers)) {
      return {
        response: { status: 200 },
        events: readInteractions(body),
      };
    }

    const payload = JSON.parse(body) as SlackRequest;
    if (payload.type === "url_verification") {
      return {
        response: {
          status: 200,
          headers: { "content-type": "text/plain" },
          body: String(payload.challenge),
        },
        events: [],
      };
    }

    return {
      response: { status: 200 },
      events: payload.type === "event_callback" ? readEvents(payload, map) : [],
    };
  },
});

const watchChannel =
  (
    kind: "message" | "mention",
    connection: CredentialSource,
  ): Trigger["onScheduleActive"] =>
  async (schedule, context) => {
    const { id } = await readSlackAccount(context, connection);
    const channel = readScheduleChannel(schedule);

    return { eventKeys: [constructSlackKey(id, kind, channel)] };
  };

/**
 * Triggers that run a schedule on what `slackEvents()` reads, for a skill whose connections include `connection`:
 * messages, one per Events API type such as `reaction_added`, and one per interaction such as a slash `command`.
 * Every schedule watching one gets its own run, with a message's `channel`, `ts`, `thread_ts`, `user`, `text` and
 * `team`, a `SlackEventData` or a `SlackInteractionData` as `task.event.data`.
 *
 * @param connection The skill's Slack connection.
 * @returns The triggers, for a skill's `triggers`.
 */
export const slackTriggers = (connection: CredentialSource) =>
  ({
    ...constructEventTriggers(connection),
    ...constructInteractionTriggers(connection),
    /** A message in a channel the app is in, or only in `config.channel` when the requester sets it. */
    message: {
      description:
        "A message is posted in a channel the app is in, or in one channel when `channel` is set",
      config: channelConfig,
      onScheduleActive: watchChannel("message", connection),
    },
    /** A message that mentions the app, in any channel or only in `config.channel`. */
    mention: {
      description:
        "Someone mentions the app in a channel it's in, or in one channel when `channel` is set",
      config: channelConfig,
      onScheduleActive: watchChannel("mention", connection),
    },
    /** A direct message to the app from the human who connected Slack for the schedule. */
    directMessage: {
      description:
        "The human who connected Slack sends the app a direct message",
      config: { type: "object", properties: {} },
      onScheduleActive: async (_schedule, context) => {
        const { id, subject } = await readSlackAccount(context, connection);
        if (subject === undefined) {
          throw new AgentJamError(
            "The schedule's Slack account names no human, so it can't watch their direct messages",
          );
        }

        return {
          eventKeys: [constructSlackKey(id, "directMessage", subject)],
        };
      },
    },
  }) satisfies Record<string, Trigger>;
