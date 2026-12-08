import { z } from "zod";
import type {
  CredentialSource,
  OAuthConnection,
  OAuthPresetOptions,
} from "../connections.js";
import { AgentJamError } from "../errors.js";
import { constructEventSchema } from "../inputs.js";
import type { Watermark } from "../polling.js";
import {
  constructIntervalProperty,
  pollSchedule,
  truncateSummary,
} from "../polling.js";
import type { Account, OAuthProfile, TokenResponse } from "../providers.js";
import {
  constructStandardProfile,
  defaultToken,
  readIdTokenClaims,
} from "../providers.js";
import type {
  Trigger,
  TriggerContext,
  TriggerEvent,
  TriggerSchedule,
} from "../types.js";
import type { WatermarkStore } from "../watermarks.js";
import { MemoryWatermarkStore } from "../watermarks.js";
import { constructOAuthPreset } from "./presets.js";

const microsoftIcon = `<svg viewBox="0 0 23 23"><path fill="#F25022" d="M1 1h10v10H1z"/><path fill="#7FBA00" d="M12 1h10v10H12z"/><path fill="#00A4EF" d="M1 12h10v10H1z"/><path fill="#FFB900" d="M12 12h10v10H12z"/></svg>`;

/** Options for `microsoftConnection()`. */
export type MicrosoftConnectionOptions = OAuthPresetOptions & {
  /** The Microsoft Graph scopes to request, such as `Mail.ReadWrite`. */
  scopes: string[];
  /**
   * Who can connect: `common` for work, school and personal accounts, `organizations` for work and school accounts,
   * `consumers` for personal accounts, or one directory's id or domain. Defaults to `common`.
   */
  tenant?: string;
};

/** Options for `microsoftTriggers()`. */
export type MicrosoftEventsOptions = {
  /** Where polls keep each schedule's progress. Defaults to a `MemoryWatermarkStore`, which forgets it on exit. */
  watermarks?: WatermarkStore;
  /** How often a schedule that doesn't set `pollIntervalMinutes` polls Microsoft Graph. Defaults to 1. */
  pollIntervalMinutes?: number;
  /** Handles a failed poll, which is tried again at the next interval. Defaults to `console.error`. */
  onError?: (error: unknown) => void;
};

/** A date and time with the time zone it's in, as Microsoft Graph sends them. */
export type MicrosoftDateTime = { dateTime: string; timeZone: string };

/** An email that arrived in a mail folder, as the `task.event.data` of an `email_received` run. */
export type MicrosoftEmailData = {
  /** The message's immutable id, which stays the same when the message moves to another folder. */
  messageId: string;
  folder: string;
  subject: string;
  /** The sender's address, unless the message has no sender. */
  from: string | null;
  fromName: string | null;
  preview: string;
  receivedAt: string;
  conversationId: string;
  hasAttachments: boolean;
  url: string;
};

/** A new event in a human's calendar, as the `task.event.data` of a `calendar_event_created` run. */
export type MicrosoftCalendarEventData = {
  /** The event's immutable id, which stays the same when the event moves to another calendar. */
  eventId: string;
  subject: string;
  /** The organizer's address, unless the event has no organizer. */
  organizer: string | null;
  /** When the event starts, in UTC. */
  start: MicrosoftDateTime;
  /** When the event ends, in UTC. */
  end: MicrosoftDateTime;
  location: string | null;
  isOnlineMeeting: boolean;
  createdAt: string;
  url: string;
};

/** A file added or changed in a human's OneDrive, as the `task.event.data` of a `file_changed` run. */
export type MicrosoftFileData = {
  itemId: string;
  name: string;
  size: number;
  mimeType: string | null;
  modifiedAt: string;
  /** The display name of whoever last changed the file, if OneDrive knows it. */
  modifiedBy: string | null;
  url: string;
};

/** @internal Checks the data of an `email_received` event. */
export const microsoftEmailSchema = z.object({
  messageId: z.string(),
  folder: z.string(),
  subject: z.string(),
  from: z.string().nullable(),
  fromName: z.string().nullable(),
  preview: z.string(),
  receivedAt: z.string(),
  conversationId: z.string(),
  hasAttachments: z.boolean(),
  url: z.string(),
});

const dateTimeSchema = z.object({ dateTime: z.string(), timeZone: z.string() });

/** @internal Checks the data of a `calendar_event_created` event. */
export const microsoftCalendarEventSchema = z.object({
  eventId: z.string(),
  subject: z.string(),
  organizer: z.string().nullable(),
  start: dateTimeSchema,
  end: dateTimeSchema,
  location: z.string().nullable(),
  isOnlineMeeting: z.boolean(),
  createdAt: z.string(),
  url: z.string(),
});

/** @internal Checks the data of a `file_changed` event. */
export const microsoftFileSchema = z.object({
  itemId: z.string(),
  name: z.string(),
  size: z.number(),
  mimeType: z.string().nullable(),
  modifiedAt: z.string(),
  modifiedBy: z.string().nullable(),
  url: z.string(),
});

type IdentityClaims = {
  tid: string;
  oid: string;
  preferred_username?: string;
  email?: string;
};

type GraphPage<Item> = {
  value: Item[];
  "@odata.nextLink"?: string;
  "@odata.deltaLink"?: string;
};

type GraphRecipient = { emailAddress?: { name?: string; address?: string } };

type GraphMessage = {
  id: string;
  "@removed"?: unknown;
  subject?: string | null;
  from?: GraphRecipient | null;
  bodyPreview?: string;
  receivedDateTime: string;
  conversationId: string;
  hasAttachments?: boolean;
  webLink: string;
};

type GraphEvent = {
  id: string;
  subject?: string | null;
  organizer?: GraphRecipient | null;
  start: MicrosoftDateTime;
  end: MicrosoftDateTime;
  location?: { displayName?: string } | null;
  isOnlineMeeting?: boolean;
  createdDateTime: string;
  webLink: string;
};

type GraphDriveItem = {
  id: string;
  name?: string;
  size?: number;
  file?: { mimeType?: string };
  deleted?: unknown;
  lastModifiedDateTime: string;
  lastModifiedBy?: { user?: { displayName?: string } };
  webUrl: string;
};

type EmailConfig = { folder?: string; pollIntervalMinutes?: number };

type PollConfig = { pollIntervalMinutes?: number };

type DeltaWatermark = { link: string };

type CalendarWatermark = { since: string; checkedAt: string };

/** What a delta sync watches, and how its changes become events. */
type DeltaFeed<Item> = {
  /** What the sync looks for, which failed polls report. */
  target: string;
  headers?: Record<string, string>;
  /** Builds the link of a sync that only sees changes from now on. */
  constructStartLink: () => string;
  constructEvent: (item: Item, accountId: string) => TriggerEvent | undefined;
};

type Polling = Required<MicrosoftEventsOptions> & {
  connection: CredentialSource;
};

const graphResource = "https://graph.microsoft.com/";

const graphApi = "https://graph.microsoft.com/v1.0";

/** Asks Outlook for ids that survive moves between folders, and for times in UTC. */
const outlookHeaders = {
  prefer: 'IdType="ImmutableId", outlook.timezone="UTC"',
};

const messageFields =
  "subject,from,bodyPreview,receivedDateTime,conversationId,hasAttachments,webLink";

const eventFields =
  "subject,organizer,start,end,location,isOnlineMeeting,createdDateTime,webLink";

const eventsPageSize = 50;

const overlapMs = 2 * 60_000;

/** The scopes every authorization asks for besides the skill's, so Microsoft names the account and issues a refresh token. */
const identityScopes = ["openid", "email", "offline_access"];

/** The OpenID scopes Microsoft grants without listing them in its token responses. */
const openIdScopes = new Set([...identityScopes, "profile"]);

/** Invariant: keys and values are canonical scopes, and each key maps to every scope it implies. */
const impliedScopes: Record<string, string[]> = {
  "mail.readwrite": ["mail.read"],
  "mail.readwrite.shared": ["mail.read.shared"],
  "calendars.readwrite": ["calendars.read"],
  "calendars.readwrite.shared": ["calendars.read.shared"],
  "contacts.readwrite": ["contacts.read"],
  "files.read.all": ["files.read"],
  "files.readwrite": ["files.read"],
  "files.readwrite.all": ["files.read.all", "files.readwrite", "files.read"],
  "sites.readwrite.all": ["sites.read.all"],
  "tasks.readwrite": ["tasks.read"],
  "notes.read.all": ["notes.read"],
  "notes.readwrite": ["notes.read"],
  "notes.readwrite.all": ["notes.read.all", "notes.readwrite", "notes.read"],
  "user.readwrite": ["user.read"],
  "user.read.all": ["user.readbasic.all"],
  "chat.read": ["chat.readbasic"],
  "chat.readwrite": ["chat.read", "chat.readbasic"],
};

const readIdentity = (body: TokenResponse) => {
  const claims = readIdTokenClaims(body) as Partial<IdentityClaims> | undefined;
  const { tid, oid, preferred_username, email } = claims ?? {};
  if (tid === undefined || oid === undefined) return undefined;

  const name = preferred_username ?? email;

  return {
    id: `${tid}.${oid}`,
    ...(name !== undefined && { name }),
  } satisfies Account;
};

// Invariant: requested and granted scopes are compared in canonical form, since Microsoft echoes them in another one.
const canonicalizeScope = (scope: string) => {
  const lowercase = scope.toLowerCase();

  return lowercase.startsWith(graphResource)
    ? lowercase.slice(graphResource.length)
    : lowercase;
};

/**
 * Builds how to run Microsoft's OAuth flow against `tenant`: `common` for both personal and work or school accounts,
 * `organizations` or `consumers` for only one kind, or one directory's id or domain.
 *
 * @param tenant The directory the human signs in through.
 * @returns The profile.
 */
export const constructMicrosoftProfile = (tenant = "common"): OAuthProfile => {
  const authority = `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0`;
  const standardProfile = constructStandardProfile({
    authorize: `${authority}/authorize`,
    token: `${authority}/token`,
  });

  return {
    ...standardProfile,
    impliedScopes,
    lostGrantErrors: ["invalid_grant", "interaction_required"],
    constructAuthorizeParams: (scopes) => {
      const requested = new Set([
        ...(scopes[defaultToken] ?? []),
        ...identityScopes,
      ]);

      return {
        ...standardProfile.constructAuthorizeParams(scopes),
        scope: [...requested].join(" "),
      };
    },
    constructAccountParams: (loginHint) => ({
      prompt: "select_account",
      ...(loginHint !== undefined && { login_hint: loginHint }),
    }),
    parseTokens: (body, previous) => {
      const parsed = standardProfile.parseTokens(body, previous);
      const account = readIdentity(body);
      const granted = parsed.scopes?.[defaultToken];

      return {
        ...parsed,
        ...(granted && {
          scopes: {
            [defaultToken]: [
              ...new Set([...granted.map(canonicalizeScope), ...openIdScopes]),
            ],
          },
        }),
        ...(account && { account }),
      };
    },
  };
};

/**
 * How to run Microsoft's OAuth flow for personal and work or school accounts alike. Every authorization also asks
 * for `openid`, `email` and `offline_access`, so the account is the human's directory and object id, named by their
 * sign-in address, and the grant keeps working between tasks. Microsoft has no endpoint that revokes a grant, so
 * revoking forgets it.
 */
export const microsoftProfile: OAuthProfile = constructMicrosoftProfile();

/**
 * Connects a skill to a human's Microsoft account, whose one consent covers every Microsoft Graph scope, such as
 * Outlook's, OneDrive's and Teams'. The client settings left out are read from `MICROSOFT_CLIENT_ID`,
 * `MICROSOFT_CLIENT_SECRET` and `MICROSOFT_REDIRECT_URI`.
 *
 * @param options The Graph scopes to request, and who can connect.
 * @returns A connection to list in a skill's `connections`.
 * @throws {AgentJamError} If a scope is a `.default` scope, or a client setting is neither passed nor set in the environment.
 */
export const microsoftConnection = ({
  scopes,
  tenant,
  ...options
}: MicrosoftConnectionOptions): OAuthConnection<"default"> => {
  const requested = scopes.map(canonicalizeScope);
  if (requested.some((scope) => scope.endsWith(".default"))) {
    throw new AgentJamError(
      "The microsoft connection can't tell whether a .default scope was granted, so list each scope the skill needs",
    );
  }

  return constructOAuthPreset(
    {
      provider: "microsoft",
      profile: constructMicrosoftProfile(tenant),
      prefix: "MICROSOFT",
      label: "Microsoft",
      icon: microsoftIcon,
    },
    { ...options, scopes: requested },
  );
};

const readMicrosoftAccount = async (
  { account }: TriggerContext,
  connection: CredentialSource,
) => {
  const connected = await account(connection);
  if (!connected) {
    throw new AgentJamError(
      "The schedule has no Microsoft account connected, so it can't watch Microsoft 365",
    );
  }

  return connected;
};

const requestGraph = (
  token: string,
  link: string,
  headers: Record<string, string> = {},
) =>
  fetch(link, {
    headers: {
      ...headers,
      accept: "application/json",
      authorization: `Bearer ${token}`,
    },
  });

const readGraphPage = async <Item>(response: Response, link: string) => {
  if (!response.ok) {
    throw new AgentJamError(
      `Microsoft Graph answered ${response.status} for ${new URL(link).pathname}: ${await response.text()}`,
    );
  }

  return (await response.json()) as GraphPage<Item>;
};

const constructPollOptions = (
  schedule: TriggerSchedule,
  { watermarks, pollIntervalMinutes, onError }: Polling,
) => ({
  schedule,
  watermarks,
  intervalMinutes:
    (schedule.config as PollConfig).pollIntervalMinutes ?? pollIntervalMinutes,
  onError,
});

/** Follows a delta sync from the link its watermark holds, firing each change, and starts it over once Graph expires it. */
const watchDelta =
  <Item>(
    polling: Polling,
    readFeed: (schedule: TriggerSchedule) => DeltaFeed<Item>,
  ): Trigger["onScheduleActive"] =>
  async (schedule, context) => {
    const { id: accountId } = await readMicrosoftAccount(
      context,
      polling.connection,
    );
    const { target, headers, constructStartLink, constructEvent } =
      readFeed(schedule);

    const poll = async (watermark: Watermark<DeltaWatermark>) => {
      let link: string | undefined = watermark.current.link;

      while (link) {
        const token = await context.credentials(polling.connection);
        const response = await requestGraph(token, link, headers);

        if (response.status === 410) {
          await watermark.advance({ link: constructStartLink() });
          throw new AgentJamError(
            "Microsoft Graph expired the sync, so it starts over from now",
          );
        }

        const page: GraphPage<Item> = await readGraphPage(response, link);

        for (const item of page.value) {
          const event = constructEvent(item, accountId);
          if (event) await context.fire(event);
        }

        link = page["@odata.nextLink"];
        await watermark.advance({
          link: link ?? page["@odata.deltaLink"] ?? watermark.current.link,
        });
      }
    };

    return pollSchedule<DeltaWatermark>({
      ...constructPollOptions(schedule, polling),
      initial: { link: constructStartLink() },
      target,
      poll,
    });
  };

const constructEmailEvent = (
  accountId: string,
  folder: string,
  message: GraphMessage,
): TriggerEvent => {
  const sender = message.from?.emailAddress;
  const data: MicrosoftEmailData = {
    messageId: message.id,
    folder,
    subject: message.subject ?? "",
    from: sender?.address ?? null,
    fromName: sender?.name ?? null,
    preview: message.bodyPreview ?? "",
    receivedAt: message.receivedDateTime,
    conversationId: message.conversationId,
    hasAttachments: message.hasAttachments ?? false,
    url: message.webLink,
  };

  return {
    id: `microsoft:${accountId}:email:${message.id}`,
    summary: truncateSummary(
      `New email from ${data.fromName ?? data.from ?? "an unknown sender"}: ${data.subject}`,
    ),
    data,
  };
};

const readEmailFeed = ({
  config,
}: TriggerSchedule): DeltaFeed<GraphMessage> => {
  const folder = (config as EmailConfig).folder ?? "inbox";

  return {
    target: `the ${folder} mail folder for new email`,
    headers: outlookHeaders,
    constructStartLink: () => {
      const query = new URLSearchParams({
        changeType: "created",
        $filter: `receivedDateTime ge ${new Date().toISOString()}`,
        $select: messageFields,
      });

      return `${graphApi}/me/mailFolders/${encodeURIComponent(folder)}/messages/delta?${query.toString()}`;
    },
    constructEvent: (message, accountId) =>
      message["@removed"] === undefined
        ? constructEmailEvent(accountId, folder, message)
        : undefined,
  };
};

const constructFileEvent = (
  accountId: string,
  item: GraphDriveItem,
): TriggerEvent => {
  const data: MicrosoftFileData = {
    itemId: item.id,
    name: item.name ?? "",
    size: item.size ?? 0,
    mimeType: item.file?.mimeType ?? null,
    modifiedAt: item.lastModifiedDateTime,
    modifiedBy: item.lastModifiedBy?.user?.displayName ?? null,
    url: item.webUrl,
  };

  return {
    id: `microsoft:${accountId}:file:${item.id}:${item.lastModifiedDateTime}`,
    summary: truncateSummary(`File changed in OneDrive: ${data.name}`),
    data,
  };
};

const readFileFeed = (): DeltaFeed<GraphDriveItem> => ({
  target: "OneDrive for changed files",
  constructStartLink: () => `${graphApi}/me/drive/root/delta?token=latest`,
  constructEvent: (item, accountId) =>
    item.file && item.deleted === undefined
      ? constructFileEvent(accountId, item)
      : undefined,
});

const constructCalendarEvent = (
  accountId: string,
  event: GraphEvent,
): TriggerEvent => {
  const data: MicrosoftCalendarEventData = {
    eventId: event.id,
    subject: event.subject ?? "",
    organizer: event.organizer?.emailAddress?.address ?? null,
    start: event.start,
    end: event.end,
    location: event.location?.displayName || null,
    isOnlineMeeting: event.isOnlineMeeting ?? false,
    createdAt: event.createdDateTime,
    url: event.webLink,
  };

  return {
    id: `microsoft:${accountId}:event:${event.id}`,
    summary: truncateSummary(`New calendar event: ${data.subject}`),
    data,
  };
};

const listEventsCreatedAfter = async (token: string, createdAfter: Date) => {
  const query = new URLSearchParams({
    $filter: `createdDateTime gt ${createdAfter.toISOString()}`,
    $orderby: "createdDateTime",
    $select: eventFields,
    $top: String(eventsPageSize),
  });
  const events: GraphEvent[] = [];
  let link: string | undefined = `${graphApi}/me/events?${query.toString()}`;

  while (link) {
    const response = await requestGraph(token, link, outlookHeaders);
    const page: GraphPage<GraphEvent> = await readGraphPage(response, link);
    events.push(...page.value);
    link = page["@odata.nextLink"];
  }

  return events;
};

const watchCalendar =
  (polling: Polling): Trigger["onScheduleActive"] =>
  async (schedule, context) => {
    const { id: accountId } = await readMicrosoftAccount(
      context,
      polling.connection,
    );

    const poll = async (watermark: Watermark<CalendarWatermark>) => {
      const startedAt = new Date().toISOString();
      const { since, checkedAt } = watermark.current;
      const from = Math.max(
        Date.parse(since),
        Date.parse(checkedAt) - overlapMs,
      );

      const events = await listEventsCreatedAfter(
        await context.credentials(polling.connection),
        new Date(from),
      );

      for (const event of events) {
        if (Date.parse(event.createdDateTime) <= Date.parse(since)) continue;

        await context.fire(constructCalendarEvent(accountId, event));
      }

      await watermark.advance({ checkedAt: startedAt });
    };

    const now = new Date().toISOString();

    return pollSchedule<CalendarWatermark>({
      ...constructPollOptions(schedule, polling),
      initial: { since: now, checkedAt: now },
      target: "the calendar for new events",
      poll,
    });
  };

/**
 * Triggers that run a schedule on a human's Microsoft 365 activity, for a skill whose connections include
 * `connection`. Each schedule polls Microsoft Graph with its token from where `watermarks` says it left off, and only
 * sees what happens after it first activates.
 *
 * @param connection The skill's Microsoft connection.
 * @param options Where polls keep their progress, and how often they run.
 * @returns The `email_received`, `calendar_event_created` and `file_changed` triggers, for a skill's `triggers`.
 */
export const microsoftTriggers = (
  connection: CredentialSource,
  {
    watermarks = new MemoryWatermarkStore(),
    pollIntervalMinutes = 1,
    onError = console.error,
  }: MicrosoftEventsOptions = {},
) => {
  const polling = { connection, watermarks, pollIntervalMinutes, onError };

  return {
    /** An email arriving in `config.folder`, or the inbox, which needs the `Mail.Read` scope. */
    email_received: {
      description:
        "An email arrives in the human's Outlook inbox, or in one mail folder when `folder` is set",
      config: {
        type: "object",
        properties: {
          folder: {
            type: "string",
            minLength: 1,
            description:
              "The mail folder to watch, as a well-known name such as archive or a folder's id. Defaults to inbox",
          },
          pollIntervalMinutes: constructIntervalProperty("new email"),
        },
      },
      event: constructEventSchema<MicrosoftEmailData>(microsoftEmailSchema),
      onScheduleActive: watchDelta(polling, readEmailFeed),
    },
    /** An event added to the human's calendar, including invitations, which needs the `Calendars.Read` scope. */
    calendar_event_created: {
      description:
        "An event is added to the human's Outlook calendar, including invitations they receive",
      config: {
        type: "object",
        properties: {
          pollIntervalMinutes: constructIntervalProperty("new events"),
        },
      },
      event: constructEventSchema<MicrosoftCalendarEventData>(
        microsoftCalendarEventSchema,
      ),
      onScheduleActive: watchCalendar(polling),
    },
    /** A file added or changed anywhere in the human's OneDrive, which needs the `Files.Read` scope. */
    file_changed: {
      description: "A file is added or changed in the human's OneDrive",
      config: {
        type: "object",
        properties: {
          pollIntervalMinutes: constructIntervalProperty("changed files"),
        },
      },
      event: constructEventSchema<MicrosoftFileData>(microsoftFileSchema),
      onScheduleActive: watchDelta(polling, readFileFeed),
    },
  } satisfies Record<string, Trigger>;
};
