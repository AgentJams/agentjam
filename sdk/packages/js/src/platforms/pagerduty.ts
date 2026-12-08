import { z } from "zod";
import type {
  CredentialSource,
  OAuthConnection,
  OAuthPresetOptions,
} from "../connections.js";
import type { EventSource } from "../events.js";
import { jsonObjectSchema } from "../inputs.js";
import type {
  ManagedWebhooksOptions,
  ProviderRequest,
  ScheduleWebhook,
} from "../managedWebhooks.js";
import {
  constructHeaderWebhooks,
  constructManagedTrigger,
  requestProvider,
  secretHeader,
  subscriptionHeader,
} from "../managedWebhooks.js";
import { truncateSummary } from "../polling.js";
import { constructStandardProfile } from "../providers.js";
import type {
  JsonObject,
  Trigger,
  TriggerContext,
  TriggerEvent,
  TriggerSchedule,
} from "../types.js";
import { constructOAuthPreset } from "./presets.js";

const pagerdutyIcon = `<svg viewBox="0 0 24 24"><path fill="#06AC38" d="M16.965 1.18C15.085.164 13.769 0 10.683 0H3.73v14.55h6.926c2.743 0 4.8-.164 6.61-1.37 1.975-1.303 3.004-3.484 3.004-6.007 0-2.716-1.262-4.896-3.305-5.994zm-5.5 10.326h-4.21V3.113l3.977-.027c3.62-.028 5.43 1.234 5.43 4.128 0 3.113-2.248 4.292-5.197 4.292zM3.73 17.61h3.525V24H3.73Z"/></svg>`;

/** Options for `pagerdutyWebhooks()`. */
export type PagerDutyWebhooksOptions = {
  /** The secret you passed to `pagerdutyTriggers()`. */
  secret: string;
};

/** The incident events a PagerDuty webhook subscription can send. */
export const pagerdutyIncidentEvents = [
  "incident.acknowledged",
  "incident.annotated",
  "incident.delegated",
  "incident.escalated",
  "incident.priority_updated",
  "incident.reassigned",
  "incident.reopened",
  "incident.resolved",
  "incident.responder.added",
  "incident.responder.replied",
  "incident.status_update_published",
  "incident.triggered",
  "incident.unacknowledged",
] as const;

/** An incident event a PagerDuty webhook subscription sends. */
export type PagerDutyIncidentEvent = (typeof pagerdutyIncidentEvents)[number];

/** An incident's change, as the `task.event.data` of an `incident` run. */
export type PagerDutyIncidentData = {
  eventType: PagerDutyIncidentEvent;
  occurredAt: string;
  /** Who made the change, such as a user's name, if anyone did. */
  agent: string | null;
  /** The incident as PagerDuty describes it, with its `id`, `title`, `status`, `urgency`, `service` and `html_url`. */
  incident: JsonObject;
};

/** @internal Checks the data of an `incident` event. */
export const pagerdutyIncidentSchema = z.object({
  eventType: z.enum(pagerdutyIncidentEvents),
  occurredAt: z.string(),
  agent: z.string().nullable(),
  incident: jsonObjectSchema,
});

type PagerDutyConfig = {
  events?: PagerDutyIncidentEvent[];
  service?: string;
  team?: string;
};

type PagerDutySubscription = { id: string; description?: string };

type PagerDutySubscriptionPage = {
  webhook_subscriptions: PagerDutySubscription[];
  more?: boolean;
};

type PagerDutyWebhook = {
  event?: {
    id?: string;
    event_type?: string;
    occurred_at?: string;
    agent?: { summary?: string } | null;
    data?: JsonObject & { title?: string };
  };
};

const pagerdutyApi = "https://api.pagerduty.com";

const subscriptionsPageSize = 100;

const referencePattern = "^[A-Z0-9]{1,32}$";

/** How to run PagerDuty's OAuth flow, which follows the standard. */
export const pagerdutyProfile = constructStandardProfile({
  authorize: "https://identity.pagerduty.com/oauth/authorize",
  token: "https://identity.pagerduty.com/oauth/token",
});

/**
 * Connects a skill to a human's PagerDuty account through a PagerDuty app's scoped OAuth. `pagerdutyTriggers()`
 * needs the `webhook_subscriptions.read` and `webhook_subscriptions.write` scopes. The client settings left out are
 * read from `PAGERDUTY_CLIENT_ID`, `PAGERDUTY_CLIENT_SECRET` and `PAGERDUTY_REDIRECT_URI`.
 *
 * @param options The scopes to request, such as `incidents.read`.
 * @returns A connection to list in a skill's `connections`.
 * @throws {AgentJamError} If a client setting is neither passed nor set in the environment.
 */
export const pagerdutyConnection = (
  options: OAuthPresetOptions & { scopes: string[] },
): OAuthConnection<"default"> =>
  constructOAuthPreset(
    {
      provider: "pagerduty",
      profile: pagerdutyProfile,
      prefix: "PAGERDUTY",
      label: "PagerDuty",
      icon: pagerdutyIcon,
    },
    options,
  );

const requestPagerDuty = <Body>(
  token: string,
  path: string,
  request: ProviderRequest = {},
) =>
  requestProvider<Body>(
    (input, init) => fetch(`${pagerdutyApi}${input as string}`, init),
    "PagerDuty",
    path,
    {
      ...request,
      headers: {
        accept: "application/vnd.pagerduty+json;version=2",
        authorization: `Bearer ${token}`,
      },
    },
  );

const findSubscription = async (token: string, name: string) => {
  for (let offset = 0; ; offset += subscriptionsPageSize) {
    const query = new URLSearchParams({
      limit: String(subscriptionsPageSize),
      offset: String(offset),
    });
    const page = await requestPagerDuty<PagerDutySubscriptionPage>(
      token,
      `/webhook_subscriptions?${query.toString()}`,
    );
    const found = page?.webhook_subscriptions.find(
      ({ description }) => description === name,
    );
    if (found || !page?.more) return found;
  }
};

const deleteSubscription = async (token: string, name: string) => {
  const existing = await findSubscription(token, name);
  if (existing) {
    await requestPagerDuty(token, `/webhook_subscriptions/${existing.id}`, {
      method: "DELETE",
    });
  }
};

const constructFilter = ({ service, team }: PagerDutyConfig) => {
  if (service !== undefined) return { type: "service_reference", id: service };
  if (team !== undefined) return { type: "team_reference", id: team };

  return { type: "account_reference" };
};

const subscribeIncidents =
  (connection: CredentialSource) =>
  async (
    { name, url, secret }: ScheduleWebhook,
    schedule: TriggerSchedule,
    context: TriggerContext,
  ) => {
    const config = schedule.config as PagerDutyConfig;
    const token = await context.credentials(connection);

    // WARNING: PagerDuty can't change a subscription's headers, so a changed URL or secret needs a new subscription.
    await deleteSubscription(token, name);
    await requestPagerDuty(token, "/webhook_subscriptions", {
      method: "POST",
      body: {
        webhook_subscription: {
          type: "webhook_subscription",
          description: name,
          events: config.events ?? [...pagerdutyIncidentEvents],
          filter: constructFilter(config),
          delivery_method: {
            type: "http_delivery_method",
            url,
            custom_headers: [
              { name: subscriptionHeader, value: name },
              { name: secretHeader, value: secret },
            ],
          },
        },
      },
    });
  };

const unsubscribeIncidents =
  (connection: CredentialSource) =>
  async (
    { name }: ScheduleWebhook,
    _: TriggerSchedule,
    context: TriggerContext,
  ) => {
    await deleteSubscription(await context.credentials(connection), name);
  };

const isIncidentEvent = (
  eventType: string | undefined,
): eventType is PagerDutyIncidentEvent =>
  pagerdutyIncidentEvents.includes(eventType as PagerDutyIncidentEvent);

const readPagerDutyWebhook = (payload: JsonObject): TriggerEvent[] => {
  const { event } = payload as PagerDutyWebhook;
  if (!event?.id || !isIncidentEvent(event.event_type)) return [];

  const agent = event.agent?.summary ?? null;
  const incident = event.data ?? {};
  const change = event.event_type
    .slice("incident.".length)
    .replace(/[._]/g, " ");
  const data: PagerDutyIncidentData = {
    eventType: event.event_type,
    occurredAt: event.occurred_at ?? "",
    agent,
    incident,
  };

  return [
    {
      id: `pagerduty:${event.id}`,
      summary: truncateSummary(
        `PagerDuty incident ${change}${agent ? ` by ${agent}` : ""}: ${incident.title ?? ""}`,
      ),
      data,
    },
  ];
};

/**
 * Reads the webhooks `pagerdutyTriggers()` subscribes to, for `agent.receiveEvents()` at the URL you passed it. It
 * checks each request carries its schedule's secret in constant time, and responds to one that doesn't with a `401`.
 *
 * @param options The secret you passed to `pagerdutyTriggers()`.
 * @returns An event source for PagerDuty's webhooks.
 */
export const pagerdutyWebhooks = ({
  secret,
}: PagerDutyWebhooksOptions): EventSource =>
  constructHeaderWebhooks("pagerduty", secret, readPagerDutyWebhook);

/**
 * Triggers that run a schedule on a PagerDuty account's incidents, for a skill whose connections include
 * `connection`, with the `webhook_subscriptions.read` and `webhook_subscriptions.write` scopes. Each schedule gets
 * its own webhook subscription, which PagerDuty sends to `url` for `pagerdutyWebhooks()` to read, and which is
 * removed once the schedule ends.
 *
 * @param connection The skill's PagerDuty connection.
 * @param options Where PagerDuty sends webhooks, and the secret they derive from.
 * @returns The `incident` trigger, for a skill's `triggers`.
 */
export const pagerdutyTriggers = (
  connection: CredentialSource,
  options: Pick<ManagedWebhooksOptions, "url" | "secret">,
) =>
  ({
    /** An incident of the account, or of `config.service` or `config.team`, changes in one of `config.events`. */
    incident: constructManagedTrigger<PagerDutyIncidentData>(
      {
        provider: "pagerduty",
        description:
          "A PagerDuty incident is triggered, acknowledged, resolved or otherwise changes",
        config: {
          type: "object",
          properties: {
            events: {
              type: "array",
              items: { enum: [...pagerdutyIncidentEvents] },
              minItems: 1,
              uniqueItems: true,
              description:
                "The incident events to run on, such as incident.triggered. Defaults to all of them",
            },
            service: {
              type: "string",
              pattern: referencePattern,
              description: "The id of the service whose incidents to watch",
            },
            team: {
              type: "string",
              pattern: referencePattern,
              description: "The id of the team whose incidents to watch",
            },
          },
          not: { required: ["service", "team"] },
        },
        subscribe: subscribeIncidents(connection),
        unsubscribe: unsubscribeIncidents(connection),
      },
      options,
      pagerdutyIncidentSchema,
    ),
  }) satisfies Record<string, Trigger>;
