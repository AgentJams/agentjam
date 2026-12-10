import { z } from "zod";
import type { EventSource } from "../events.js";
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
import type {
  ConnectionFetch,
  JsonObject,
  SecretConnection,
  Trigger,
  TriggerContext,
  TriggerEvent,
  TriggerSchedule,
} from "../types.js";
import { constructSecretPreset } from "./presets.js";

/** Options for `datadogWebhooks()`. */
export type DatadogWebhooksOptions = {
  /** The secret you passed to `datadogTriggers()`. */
  secret: string;
};

/** A monitor's alert, warning or recovery, as the `task.event.data` of a `monitor_alert` run. */
export type DatadogAlertData = {
  monitorId: string;
  title: string;
  status: "firing" | "resolved";
  severity: "critical" | "warning" | "info";
  message: string;
  tags: string[];
  query: string;
  /** The monitor's page in Datadog. */
  url: string;
  changedAt: string;
};

/** @internal Checks the data of a `monitor_alert` event. */
export const datadogAlertSchema = z.object({
  monitorId: z.string(),
  title: z.string(),
  status: z.enum(["firing", "resolved"]),
  severity: z.enum(["critical", "warning", "info"]),
  message: z.string(),
  tags: z.array(z.string()),
  query: z.string(),
  url: z.string(),
  changedAt: z.string(),
});

type DatadogState = Pick<DatadogAlertData, "status" | "severity">;

type DatadogWebhookPayload = Record<
  | "eventId"
  | "monitorId"
  | "transition"
  | "title"
  | "message"
  | "date"
  | "query"
  | "tags"
  | "url",
  string
>;

type DatadogEvent = {
  attributes: {
    timestamp: string;
    message?: string;
    tags?: string[];
    attributes?: {
      title?: string;
      evt?: { id?: string };
      monitor?: {
        id?: number;
        name?: string;
        query?: string;
        transition?: { transition_type?: string };
      };
    };
  };
};

type DatadogEventPage = {
  data: DatadogEvent[];
  meta?: { page?: { after?: string } };
};

type DatadogRule = { id: string; attributes: { name: string } };

const webhooksPath = "/api/v1/integration/webhooks/configuration/webhooks";

const variablesPath =
  "/api/v1/integration/webhooks/configuration/custom-variables";

const rulesPath = "/api/v2/monitor/notification_rule";

const maxEventPages = 10;

const maxMessageLength = 10_000;

const webhookStates: Record<string, DatadogState> = {
  Triggered: { status: "firing", severity: "critical" },
  Warn: { status: "firing", severity: "warning" },
  Recovered: { status: "resolved", severity: "info" },
};

const transitionStates: Record<string, DatadogState> = {
  alert: { status: "firing", severity: "critical" },
  warning: { status: "firing", severity: "warning" },
  "alert recovery": { status: "resolved", severity: "info" },
  "warning recovery": { status: "resolved", severity: "info" },
};

const transitionsQuery = `source:alert @monitor.transition.transition_type:(${Object.keys(
  transitionStates,
)
  .map((transition) => `"${transition}"`)
  .join(" OR ")})`;

/**
 * Connects a skill to a Datadog organization with an API key and a service account's application key, which the
 * human enters in the platform's form and tasks reach through `connectionFetch()`.
 *
 * @param options The requests the skill may send, and descriptions replacing the defaults of `site`, `apiKey` and `applicationKey`.
 * @returns A connection to list in a skill's `connections`.
 * @throws {AgentJamError} If an allowed request is invalid, or `descriptions` names a field the connection doesn't ask for.
 */
export const datadogConnection = constructSecretPreset("datadog", [
  "site",
  "apiKey",
  "applicationKey",
]);

const constructAppUrl = (site: string) =>
  site.split(".").length === 2 ? `https://app.${site}` : `https://${site}`;

const constructVariableName = (name: string) =>
  `${name.toUpperCase().replaceAll("-", "_")}_SECRET`;

const requestDatadog = <Body>(
  fetch: ConnectionFetch,
  path: string,
  request: ProviderRequest = {},
) => requestProvider<Body>(fetch, "Datadog", path, request);

const upsertResource = async (
  fetch: ConnectionFetch,
  path: string,
  resource: JsonObject & { name: string },
) => {
  const existing = await requestDatadog(fetch, `${path}/${resource.name}`);
  await requestDatadog(fetch, existing ? `${path}/${resource.name}` : path, {
    method: existing ? "PUT" : "POST",
    body: resource,
  });
};

const findRule = async (fetch: ConnectionFetch, name: string) => {
  const query = new URLSearchParams({
    filters: JSON.stringify({ text: name }),
  });
  const rules = await requestDatadog<{ data?: DatadogRule[] }>(
    fetch,
    `${rulesPath}?${query.toString()}`,
  );

  return rules?.data?.find(({ attributes }) => attributes.name === name);
};

const upsertRule = async (
  fetch: ConnectionFetch,
  name: string,
  scope: string,
) => {
  const existing = await findRule(fetch, name);
  const attributes = {
    name,
    filter: { scope },
    recipients: [`webhook-${name}`],
  };

  await requestDatadog(
    fetch,
    existing ? `${rulesPath}/${existing.id}` : rulesPath,
    {
      method: existing ? "PATCH" : "POST",
      body: {
        data: {
          type: "monitor-notification-rule",
          ...(existing && { id: existing.id }),
          attributes,
        },
      },
    },
  );
};

const subscribeMonitors =
  (connection: SecretConnection) =>
  async (
    { name, url, secret }: ScheduleWebhook,
    { config }: TriggerSchedule,
    context: TriggerContext,
  ) => {
    const fetch = context.connectionFetch(connection);
    const { site = "datadoghq.com" } =
      await context.connectionConfig(connection);
    const variable = constructVariableName(name);

    await upsertResource(fetch, variablesPath, {
      name: variable,
      value: secret,
      is_secret: true,
    });
    await upsertResource(fetch, webhooksPath, {
      name,
      url,
      payload: JSON.stringify({
        eventId: "$ID",
        monitorId: "$ALERT_ID",
        transition: "$ALERT_TRANSITION",
        title: "$EVENT_TITLE",
        message: "$TEXT_ONLY_MSG",
        date: "$DATE",
        query: "$ALERT_QUERY",
        tags: "$TAGS",
        url: `${constructAppUrl(site)}/monitors/$ALERT_ID`,
      }),
      custom_headers: JSON.stringify({
        [subscriptionHeader]: name,
        [secretHeader]: `$${variable}`,
      }),
      encode_as: "json",
    });
    await upsertRule(fetch, name, config.scope as string);
  };

const unsubscribeMonitors =
  (connection: SecretConnection) =>
  async (
    { name }: ScheduleWebhook,
    _: TriggerSchedule,
    context: TriggerContext,
  ) => {
    const fetch = context.connectionFetch(connection);
    const rule = await findRule(fetch, name);
    if (rule) {
      await requestDatadog(fetch, `${rulesPath}/${rule.id}`, {
        method: "DELETE",
      });
    }

    await requestDatadog(fetch, `${webhooksPath}/${name}`, {
      method: "DELETE",
    });
    await requestDatadog(
      fetch,
      `${variablesPath}/${constructVariableName(name)}`,
      { method: "DELETE" },
    );
  };

const constructAlertEvent = (
  eventId: string,
  data: DatadogAlertData,
): TriggerEvent => ({
  id: `datadog:${data.monitorId}:${eventId}`,
  summary: truncateSummary(`Datadog monitor ${data.status}: ${data.title}`),
  data: { ...data, message: data.message.slice(0, maxMessageLength) },
});

const readDatadogWebhook = (payload: JsonObject): TriggerEvent[] => {
  const { eventId, monitorId, transition, date, tags, ...fields } =
    payload as DatadogWebhookPayload;
  const state = webhookStates[transition];
  if (!state || !eventId || !monitorId) return [];

  return [
    constructAlertEvent(eventId, {
      monitorId,
      title: fields.title,
      ...state,
      message: fields.message,
      tags: tags.split(",").filter(Boolean),
      query: fields.query,
      url: fields.url,
      changedAt: new Date(Number(date)).toISOString(),
    }),
  ];
};

const listEvents = async (
  fetch: ConnectionFetch,
  query: string,
  since: Date,
) => {
  const events: DatadogEvent[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxEventPages; page++) {
    const search = new URLSearchParams({
      "filter[query]": query,
      "filter[from]": String(since.getTime()),
      sort: "timestamp",
      "page[limit]": "1000",
      ...(cursor !== undefined && { "page[cursor]": cursor }),
    });
    const found = await requestDatadog<DatadogEventPage>(
      fetch,
      `/api/v2/events?${search.toString()}`,
    );

    events.push(...(found?.data ?? []));
    cursor = found?.meta?.page?.after;
    if (cursor === undefined) break;
  }

  return events;
};

const constructTransitionEvents = (
  { attributes }: DatadogEvent,
  appUrl: string,
): TriggerEvent[] => {
  const { title, evt, monitor } = attributes.attributes ?? {};
  const state = transitionStates[monitor?.transition?.transition_type ?? ""];
  if (monitor?.id === undefined || evt?.id === undefined || !state) return [];

  return [
    constructAlertEvent(evt.id, {
      monitorId: String(monitor.id),
      title: title ?? monitor.name ?? "",
      ...state,
      message: attributes.message ?? "",
      tags: attributes.tags ?? [],
      query: monitor.query ?? "",
      url: `${appUrl}/monitors/${monitor.id}`,
      changedAt: new Date(attributes.timestamp).toISOString(),
    }),
  ];
};

const reconcileMonitors =
  (connection: SecretConnection) =>
  async (since: Date, { config }: TriggerSchedule, context: TriggerContext) => {
    const fetch = context.connectionFetch(connection);
    const { site = "datadoghq.com" } =
      await context.connectionConfig(connection);
    const query = `${transitionsQuery} (${config.scope as string})`;
    const events = await listEvents(fetch, query, since);

    return events.flatMap((event) =>
      constructTransitionEvents(event, constructAppUrl(site)),
    );
  };

/**
 * Reads the webhooks `datadogTriggers()` creates, for `agent.receiveEvents()` at the URL you passed it. It checks
 * each request carries its schedule's secret in constant time, and responds to one that doesn't with a `401`.
 *
 * @param options The secret you passed to `datadogTriggers()`.
 * @returns An event source for Datadog's webhooks.
 */
export const datadogWebhooks = ({
  secret,
}: DatadogWebhooksOptions): EventSource =>
  constructHeaderWebhooks("datadog", secret, readDatadogWebhook);

/**
 * Triggers that run a schedule when a Datadog organization's monitors alert, for a skill whose connections include
 * `connection`, with an application key holding the `events_read`, `manage_integrations` and
 * `monitor_notification_rules_write` permissions. Each schedule gets its own webhook and notification rule, which
 * Datadog sends to `url` for `datadogWebhooks()` to read, and a poll of the event stream for any webhook it loses.
 * Both are removed once the schedule ends.
 *
 * @param connection The skill's Datadog connection.
 * @param options Where Datadog sends webhooks, the secret they derive from, and how the fallback polls run.
 * @returns The `monitor_alert` trigger, for a skill's `triggers`.
 */
export const datadogTriggers = (
  connection: SecretConnection,
  options: ManagedWebhooksOptions,
) =>
  ({
    /** A monitor whose tags match `config.scope` alerts, warns or recovers, once per transition. */
    monitor_alert: constructManagedTrigger<DatadogAlertData>(
      {
        provider: "datadog",
        description:
          "A Datadog monitor whose tags match a scope alerts, warns or recovers",
        config: {
          type: "object",
          properties: {
            scope: {
              type: "string",
              minLength: 1,
              description:
                "The monitors to watch, by their tags, such as service:checkout AND env:prod",
            },
          },
          required: ["scope"],
        },
        subscribe: subscribeMonitors(connection),
        unsubscribe: unsubscribeMonitors(connection),
        reconcile: reconcileMonitors(connection),
      },
      options,
      datadogAlertSchema,
    ),
  }) satisfies Record<string, Trigger>;
