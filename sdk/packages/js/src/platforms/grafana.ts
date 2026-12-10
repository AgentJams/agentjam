import { createHmac } from "node:crypto";
import { z } from "zod";
import { AgentJamError } from "../errors.js";
import type { EventSource } from "../events.js";
import { readSourceRequest } from "../events.js";
import type {
  ManagedWebhooksOptions,
  ProviderRequest,
  ScheduleWebhook,
} from "../managedWebhooks.js";
import {
  computeWebhookSecret,
  constructManagedTrigger,
  constructWebhookKey,
  isMatchingSecret,
  requestProvider,
} from "../managedWebhooks.js";
import { truncateSummary } from "../polling.js";
import type {
  ConnectionFetch,
  SecretConnection,
  Trigger,
  TriggerContext,
  TriggerEvent,
  TriggerSchedule,
} from "../types.js";
import { constructSecretPreset } from "./presets.js";

/** Options for `grafanaWebhooks()`. */
export type GrafanaWebhooksOptions = {
  /** The secret you passed to `grafanaTriggers()`. */
  secret: string;
};

/** An alert that started or stopped firing, as the `task.event.data` of an `alert` run. */
export type GrafanaAlertData = {
  status: "firing" | "resolved";
  /** The alert's `alertname` label. */
  title: string;
  /** The alert's labels, leaving out Grafana's own, which start with `__`. */
  labels: Record<string, string>;
  annotations: Record<string, string>;
  fingerprint: string;
  startsAt: string;
  endsAt: string;
  /** The alert rule's page in Grafana. */
  url?: string;
};

/** @internal Checks the data of an `alert` event. */
export const grafanaAlertSchema = z.object({
  status: z.enum(["firing", "resolved"]),
  title: z.string(),
  labels: z.record(z.string(), z.string()),
  annotations: z.record(z.string(), z.string()),
  fingerprint: z.string(),
  startsAt: z.string(),
  endsAt: z.string(),
  url: z.string().exactOptional(),
});

type GrafanaAlert = {
  labels: Record<string, string>;
  annotations: Record<string, string>;
  startsAt: string;
  endsAt: string;
  fingerprint: string;
  generatorURL?: string;
};

type GrafanaMatcher = [label: string, operator: string, value: string];

type GrafanaRoute = {
  receiver?: string;
  object_matchers?: GrafanaMatcher[];
  continue?: boolean;
  routes?: GrafanaRoute[];
  [setting: string]: unknown;
};

const contactPointsPath = "/api/v1/provisioning/contact-points";

const policiesPath = "/api/v1/provisioning/policies";

const signatureHeader = "x-grafana-alerting-signature";

const timestampHeader = "x-grafana-alerting-timestamp";

const maxWebhookAgeSeconds = 300;

const matcherPattern =
  /([A-Za-z_]\w*)\s*(=~|!~|!=|=)\s*(?:"((?:[^"\\]|\\.)*)"|([^,"]*))/g;

/**
 * Connects a skill to a Grafana instance with a service account token, which the human enters in the platform's form
 * and tasks reach through `connectionFetch()`.
 *
 * @param options The requests the skill may send, and descriptions replacing the defaults of `baseUrl` and `token`.
 * @returns A connection to list in a skill's `connections`.
 * @throws {AgentJamError} If an allowed request is invalid, or `descriptions` names a field the connection doesn't ask for.
 */
export const grafanaConnection = constructSecretPreset("grafana", [
  "baseUrl",
  "token",
]);

const parseMatchers = (matchers = ""): GrafanaMatcher[] => {
  if (matchers.replace(matcherPattern, "").replace(/[\s,]/g, "") !== "") {
    throw new AgentJamError(
      `Grafana matchers must be label matchers like service="checkout", not ${matchers}`,
    );
  }

  return [...matchers.matchAll(matcherPattern)].map(
    ([, label = "", operator = "", quoted, bare = ""]) => [
      label,
      operator,
      quoted === undefined ? bare.trim() : quoted.replace(/\\(.)/g, "$1"),
    ],
  );
};

const requestGrafana = <Body>(
  fetch: ConnectionFetch,
  path: string,
  request: ProviderRequest = {},
) =>
  requestProvider<Body>(fetch, "Grafana", path, {
    ...request,
    headers: { "x-disable-provenance": "true" },
  });

const findContactPoint = async (fetch: ConnectionFetch, name: string) => {
  const found = await requestGrafana<{ uid: string }[]>(
    fetch,
    `${contactPointsPath}?${new URLSearchParams({ name }).toString()}`,
  );

  return found?.[0];
};

// WARNING: Grafana keeps every notification policy in one tree, so schedules updating it at once can drop a route.
const updatePolicies = async (
  fetch: ConnectionFetch,
  update: (routes: GrafanaRoute[]) => GrafanaRoute[],
) => {
  const { routes = [], ...root } =
    (await requestGrafana<GrafanaRoute>(fetch, policiesPath)) ?? {};

  await requestGrafana(fetch, policiesPath, {
    method: "PUT",
    body: { ...root, routes: update(routes) },
  });
};

const subscribeAlerts =
  (connection: SecretConnection) =>
  async (
    { name, url, secret }: ScheduleWebhook,
    { config }: TriggerSchedule,
    context: TriggerContext,
  ) => {
    const matchers = parseMatchers(config.matchers as string | undefined);
    const fetch = context.connectionFetch(connection);
    const existing = await findContactPoint(fetch, name);
    const uid = existing?.uid ?? name;

    await requestGrafana(
      fetch,
      existing ? `${contactPointsPath}/${uid}` : contactPointsPath,
      {
        method: existing ? "PUT" : "POST",
        body: {
          uid,
          name,
          type: "webhook",
          settings: {
            url,
            httpMethod: "POST",
            hmacConfig: { secret, header: signatureHeader, timestampHeader },
          },
          disableResolveMessage: false,
        },
      },
    );
    await updatePolicies(fetch, (routes) => [
      { receiver: name, object_matchers: matchers, continue: true },
      ...routes.filter(({ receiver }) => receiver !== name),
    ]);
  };

const unsubscribeAlerts =
  (connection: SecretConnection) =>
  async (
    { name }: ScheduleWebhook,
    _: TriggerSchedule,
    context: TriggerContext,
  ) => {
    const fetch = context.connectionFetch(connection);
    await updatePolicies(fetch, (routes) =>
      routes.filter(({ receiver }) => receiver !== name),
    );

    const existing = await findContactPoint(fetch, name);
    if (existing) {
      await requestGrafana(fetch, `${contactPointsPath}/${existing.uid}`, {
        method: "DELETE",
      });
    }
  };

const constructAlertEvent = (
  alert: GrafanaAlert,
  status: GrafanaAlertData["status"],
): TriggerEvent => {
  const labels = Object.fromEntries(
    Object.entries(alert.labels).filter(([label]) => !label.startsWith("__")),
  );
  const title = alert.labels.alertname ?? alert.fingerprint;
  const data: GrafanaAlertData = {
    status,
    title,
    labels,
    annotations: alert.annotations,
    fingerprint: alert.fingerprint,
    startsAt: alert.startsAt,
    endsAt: alert.endsAt,
    ...(alert.generatorURL && { url: alert.generatorURL }),
  };

  return {
    id: `grafana:${alert.fingerprint}:${Date.parse(alert.startsAt)}:${status}`,
    summary: truncateSummary(`Grafana alert ${status}: ${title}`),
    data,
  };
};

const reconcileAlerts =
  (connection: SecretConnection) =>
  async (since: Date, { config }: TriggerSchedule, context: TriggerContext) => {
    const filters = parseMatchers(config.matchers as string | undefined).map(
      ([label, operator, value]) => [
        "filter",
        `${label}${operator}${JSON.stringify(value)}`,
      ],
    );
    const query = new URLSearchParams([
      ["active", "true"],
      ["silenced", "false"],
      ["inhibited", "false"],
      ...filters,
    ]);
    const alerts = await requestGrafana<GrafanaAlert[]>(
      context.connectionFetch(connection),
      `/api/alertmanager/grafana/api/v2/alerts?${query.toString()}`,
    );

    return (alerts ?? [])
      .filter(({ startsAt }) => Date.parse(startsAt) >= since.getTime())
      .toSorted(
        (first, second) =>
          Date.parse(first.startsAt) - Date.parse(second.startsAt),
      )
      .map((alert) => constructAlertEvent(alert, "firing"));
  };

const readReceiver = (body: string) => {
  try {
    const { receiver } = JSON.parse(body) as { receiver?: unknown };

    return typeof receiver === "string" ? receiver : "";
  } catch {
    return "";
  }
};

const isSigned = (secret: string, headers: Headers, body: string) => {
  const timestamp = headers.get(timestampHeader) ?? "";
  const ageSeconds = Math.abs(Date.now() / 1000 - Number(timestamp));
  if (Number.isNaN(ageSeconds) || ageSeconds > maxWebhookAgeSeconds) {
    return false;
  }

  const webhookSecret = computeWebhookSecret(secret, readReceiver(body));
  const expected = createHmac("sha256", webhookSecret)
    .update(`${timestamp}:${body}`)
    .digest("hex");

  return isMatchingSecret(headers.get(signatureHeader), expected);
};

/**
 * Reads the webhooks `grafanaTriggers()` creates, for `agent.receiveEvents()` at the URL you passed it. It checks
 * each request's signature with its schedule's secret in constant time, and responds to one that isn't signed in the
 * last five minutes with a `401`.
 *
 * @param options The secret you passed to `grafanaTriggers()`.
 * @returns An event source for Grafana's webhooks.
 */
export const grafanaWebhooks = ({
  secret,
}: GrafanaWebhooksOptions): EventSource => ({
  receive: async (request) => {
    const { headers, body } = await readSourceRequest(request);
    if (!isSigned(secret, headers, body)) {
      return {
        response: { status: 401, body: "Invalid Grafana signature" },
        events: [],
      };
    }

    const { receiver, alerts } = JSON.parse(body) as {
      receiver: string;
      alerts: (GrafanaAlert & { status: GrafanaAlertData["status"] })[];
    };
    const eventKeys = [constructWebhookKey("grafana", receiver)];

    return {
      response: { status: 200 },
      events: alerts.map((alert) => ({
        type: "event",
        eventKeys,
        event: constructAlertEvent(alert, alert.status),
      })),
    };
  },
});

/**
 * Triggers that run a schedule when a Grafana instance's alerts fire or resolve, for a skill whose connections
 * include `connection`, with a service account token allowed to write notification settings, such as an Editor's.
 * Each schedule gets its own webhook contact point and a notification policy that copies it the alerts it watches
 * before the rest of the policy tree routes them as before, plus a poll of firing alerts for any webhook it loses.
 * Both are removed once the schedule ends.
 *
 * @param connection The skill's Grafana connection.
 * @param options Where Grafana sends webhooks, the secret they derive from, and how the fallback polls run.
 * @returns The `alert` trigger, for a skill's `triggers`.
 */
export const grafanaTriggers = (
  connection: SecretConnection,
  options: ManagedWebhooksOptions,
) =>
  ({
    /** An alert matching `config.matchers` starts or stops firing. */
    alert: constructManagedTrigger<GrafanaAlertData>(
      {
        provider: "grafana",
        description: "A Grafana alert starts or stops firing",
        config: {
          type: "object",
          properties: {
            matchers: {
              type: "string",
              description:
                'Label matchers narrowing the alerts to watch, such as service="checkout",env=~"prod|staging". Every alert is watched when left out',
            },
          },
        },
        subscribe: subscribeAlerts(connection),
        unsubscribe: unsubscribeAlerts(connection),
        reconcile: reconcileAlerts(connection),
      },
      options,
      grafanaAlertSchema,
    ),
  }) satisfies Record<string, Trigger>;
