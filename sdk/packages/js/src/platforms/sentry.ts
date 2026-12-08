import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type {
  CredentialSource,
  OAuthConnection,
  OAuthPresetOptions,
} from "../connections.js";
import type { EventSource } from "../events.js";
import { readSourceRequest } from "../events.js";
import { constructEventSchema } from "../inputs.js";
import type { Watermark } from "../polling.js";
import {
  constructIntervalProperty,
  pollSchedule,
  truncateSummary,
} from "../polling.js";
import { constructStandardProfile } from "../providers.js";
import type { JsonObject, Trigger, TriggerEvent } from "../types.js";
import type { WatermarkStore } from "../watermarks.js";
import { MemoryWatermarkStore } from "../watermarks.js";
import { constructOAuthPreset } from "./presets.js";
import type { SentryRegion } from "./sentryApi.js";
import {
  organizationProperty,
  regionProperty,
  requestSentry,
  slugPattern,
} from "./sentryApi.js";
import { constructWebhookTriggers, readSentryWebhook } from "./sentryEvents.js";

const sentryIcon = `<svg viewBox="0 0 24 24"><path fill="currentColor" d="M13.91 2.505c-.873-1.448-2.972-1.448-3.844 0L6.904 7.92a15.478 15.478 0 0 1 8.53 12.811h-2.221A13.301 13.301 0 0 0 5.784 9.814l-2.926 5.06a7.65 7.65 0 0 1 4.435 5.848H2.194a.365.365 0 0 1-.298-.534l1.413-2.402a5.16 5.16 0 0 0-1.614-.913L.296 19.275a2.182 2.182 0 0 0 .812 2.999 2.24 2.24 0 0 0 1.086.288h6.983a9.322 9.322 0 0 0-3.845-8.318l1.11-1.922a11.47 11.47 0 0 1 4.95 10.24h5.915a17.242 17.242 0 0 0-7.885-15.28l2.244-3.845a.37.37 0 0 1 .504-.13c.255.14 9.75 16.708 9.928 16.9a.365.365 0 0 1-.327.543h-2.287c.029.612.029 1.223 0 1.831h2.297a2.206 2.206 0 0 0 1.922-3.31z"/></svg>`;

export type { SentryRegion } from "./sentryApi.js";
export type { SentryEventData, SentryResourceName } from "./sentryEvents.js";

/** Options for `sentryTriggers()`. */
export type SentryEventsOptions = {
  /** Where polls keep each schedule's progress. Defaults to a `MemoryWatermarkStore`, which forgets it on exit. */
  watermarks?: WatermarkStore;
  /** How often a schedule that doesn't set `pollIntervalMinutes` polls Sentry. Defaults to 1. */
  pollIntervalMinutes?: number;
  /** Handles a failed poll, which is tried again at the next interval. Defaults to `console.error`. */
  onError?: (error: unknown) => void;
  /** The slug of your Sentry integration, whose webhooks `sentryWebhooks()` reads. The webhook triggers need it. */
  integration?: string;
};

/** Options for `sentryWebhooks()`. */
export type SentryWebhooksOptions = {
  /** The client secret of your Sentry integration, which signs each webhook. */
  secret: string;
};

/** A new Sentry issue, as the `task.event.data` of an `error_reported` run. */
export type SentryErrorData = {
  region: SentryRegion;
  organization: string;
  project: string;
  issueId: string;
  /** The issue's id as Sentry shows it, such as `SHOP-1A`. */
  shortId: string;
  title: string;
  culprit: string | null;
  level: string;
  url: string;
  firstSeen: string;
};

/** @internal Checks the data of an `error_reported` event. */
export const sentryErrorSchema = z.object({
  region: z.enum(["us", "de"]),
  organization: z.string(),
  project: z.string(),
  issueId: z.string(),
  shortId: z.string(),
  title: z.string(),
  culprit: z.string().nullable(),
  level: z.string(),
  url: z.string(),
  firstSeen: z.string(),
});

type SentryIssue = {
  id: string;
  shortId: string;
  title: string;
  culprit: string | null;
  permalink: string;
  level: string;
  firstSeen: string;
};

type SentryConfig = {
  region?: SentryRegion;
  organization: string;
  project: string;
  pollIntervalMinutes?: number;
};

type SentryWatermark = { since: string; checkedAt: string };

type Polling = Required<Omit<SentryEventsOptions, "integration">> & {
  connection: CredentialSource;
};

/** How to run Sentry's OAuth flow, which follows the standard. */
export const sentryProfile = constructStandardProfile({
  authorize: "https://sentry.io/oauth/authorize/",
  token: "https://sentry.io/oauth/token/",
});

/**
 * Connects a skill to a human's Sentry organization. `sentryTriggers()` needs the `event:read`, `project:read` and
 * `org:read` scopes. The client settings left out are read from `SENTRY_CLIENT_ID`, `SENTRY_CLIENT_SECRET` and
 * `SENTRY_REDIRECT_URI`.
 *
 * @param options The scopes to request.
 * @returns A connection to list in a skill's `connections`.
 * @throws {AgentJamError} If a client setting is neither passed nor set in the environment.
 */
export const sentryConnection = (
  options: OAuthPresetOptions & { scopes: string[] },
): OAuthConnection<"default"> =>
  constructOAuthPreset(
    {
      provider: "sentry",
      profile: sentryProfile,
      prefix: "SENTRY",
      label: "Sentry",
      icon: sentryIcon,
    },
    options,
  );

const issuesPageSize = 100;

const overlapMs = 2 * 60_000;

const listNewIssues = async (
  token: string,
  { region = "us", organization, project }: SentryConfig,
  firstSeenAfter: Date,
) => {
  const query = new URLSearchParams({
    query: `is:unresolved firstSeen:>${firstSeenAfter.toISOString()}`,
    sort: "new",
    limit: String(issuesPageSize),
  });

  return requestSentry<SentryIssue[]>(
    token,
    region,
    `/api/0/projects/${organization}/${project}/issues/?${query.toString()}`,
  );
};

const constructErrorEvent = (
  { region = "us", organization, project }: SentryConfig,
  issue: SentryIssue,
): TriggerEvent => {
  const data: SentryErrorData = {
    region,
    organization,
    project,
    issueId: issue.id,
    shortId: issue.shortId,
    title: issue.title,
    culprit: issue.culprit,
    level: issue.level,
    url: issue.permalink,
    firstSeen: issue.firstSeen,
  };

  return {
    id: `sentry:${region}:${organization}:${issue.id}`,
    summary: truncateSummary(
      `New Sentry error ${issue.shortId}: ${issue.title}`,
    ),
    data,
  };
};

const watchProject =
  ({
    connection,
    watermarks,
    pollIntervalMinutes,
    onError,
  }: Polling): Trigger["onScheduleActive"] =>
  async (schedule, { credentials, fire }) => {
    const config = schedule.config as SentryConfig;

    const poll = async (watermark: Watermark<SentryWatermark>) => {
      const startedAt = new Date().toISOString();
      const { since, checkedAt } = watermark.current;
      const from = Math.max(
        Date.parse(since),
        Date.parse(checkedAt) - overlapMs,
      );

      const issues = await listNewIssues(
        await credentials(connection),
        config,
        new Date(from),
      );

      const fresh = issues
        .filter(({ firstSeen }) => Date.parse(firstSeen) > Date.parse(since))
        .toSorted(
          (first, second) =>
            Date.parse(first.firstSeen) - Date.parse(second.firstSeen),
        );

      for (const issue of fresh) {
        await fire(constructErrorEvent(config, issue));
      }

      await watermark.advance({ checkedAt: startedAt });
    };

    const now = new Date().toISOString();

    return pollSchedule<SentryWatermark>({
      schedule,
      watermarks,
      intervalMinutes: config.pollIntervalMinutes ?? pollIntervalMinutes,
      onError,
      initial: { since: now, checkedAt: now },
      target: `${config.organization}/${config.project} for new Sentry errors`,
      poll,
    });
  };

const isSigned = (secret: string, headers: Headers, body: string) => {
  const expected = Buffer.from(
    createHmac("sha256", secret).update(body).digest("hex"),
  );
  const signature = Buffer.from(headers.get("sentry-hook-signature") ?? "");

  return (
    signature.length === expected.length && timingSafeEqual(signature, expected)
  );
};

/**
 * Reads the webhooks of your Sentry integration, for `agent.receiveEvents()` at its webhook URL. It verifies each
 * request's `Sentry-Hook-Signature` in constant time, and reads it under the keys the webhook triggers of
 * `sentryTriggers()` subscribe to.
 *
 * @param options The integration's client secret.
 * @returns An event source for Sentry's webhooks.
 */
export const sentryWebhooks = ({
  secret,
}: SentryWebhooksOptions): EventSource => ({
  receive: async (request) => {
    const { headers, body } = await readSourceRequest(request);
    if (!isSigned(secret, headers, body)) {
      return {
        response: { status: 401, body: "Invalid Sentry signature" },
        events: [],
      };
    }

    const resource = headers.get("sentry-hook-resource") ?? "";
    const requestId = headers.get("request-id");
    const payload = JSON.parse(body) as JsonObject;

    return {
      response: { status: 200 },
      events:
        requestId === null
          ? []
          : readSentryWebhook(resource, requestId, payload),
    };
  },
});

/**
 * Triggers that run a schedule on a Sentry organization's activity, for a skill whose connections include
 * `connection`, with the `event:read`, `project:read` and `org:read` scopes. `error_reported` polls with the
 * schedule's token from where `watermarks` says it left off, while the trigger named after each webhook resource,
 * such as `issue`, runs on the webhooks `sentryWebhooks()` reads from the organization's install of `integration`.
 *
 * @param connection The skill's Sentry connection.
 * @param options Where polls keep their progress, how often they run, and your Sentry integration's slug.
 * @returns The `error_reported` trigger, and one per webhook resource, for a skill's `triggers`.
 */
export const sentryTriggers = (
  connection: CredentialSource,
  {
    watermarks = new MemoryWatermarkStore(),
    pollIntervalMinutes = 1,
    onError = console.error,
    integration,
  }: SentryEventsOptions = {},
) => {
  const polling = { connection, watermarks, pollIntervalMinutes, onError };

  return {
    ...constructWebhookTriggers(connection, integration),
    /** A new unresolved issue in `config.project`, once per issue, which an issue that regresses after it's resolved doesn't repeat. */
    error_reported: {
      description: "Sentry sees a new unresolved issue in a project",
      config: {
        type: "object",
        properties: {
          region: regionProperty,
          organization: organizationProperty,
          project: {
            type: "string",
            pattern: slugPattern,
            description: "The slug of the Sentry project to watch",
          },
          pollIntervalMinutes: constructIntervalProperty("new errors"),
        },
        required: ["organization", "project"],
      },
      event: constructEventSchema<SentryErrorData>(sentryErrorSchema),
      onScheduleActive: watchProject(polling),
    },
  } satisfies Record<string, Trigger>;
};
