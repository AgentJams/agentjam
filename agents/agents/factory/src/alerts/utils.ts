import { truncate } from "@agentjam/lib-utils";
import type { TriggerEvent } from "@agentjam/sdk";
import type { ReportedError } from "../errors/types.js";
import { toGrafanaAlert } from "../telemetry/adapters/grafana.js";
import type { Alert, AlertSeverity } from "../telemetry/types.js";
import { tagsToLabels } from "../telemetry/utils.js";
import {
  ALERT_SEVERITIES,
  GRAFANA_DATA_SOURCE_ALERTS,
  GRAFANA_INSIGHTS_FOLDER,
  MAX_ALERT_MESSAGE_CHARS,
  MAX_FIRING_ALERTS,
  MISSING_TELEMETRY_QUERY,
  PROVIDER_TITLES,
} from "./constants.js";
import type {
  DatadogAlertEvent,
  GrafanaAlertEvent,
  TriggeredAlert,
} from "./types.js";

export const isFiringEvent = ({ data }: TriggerEvent) =>
  data?.status === "firing";

export const fromDatadogAlert = (
  id: string,
  { monitorId, message, tags, query, changedAt, ...alert }: DatadogAlertEvent,
): TriggeredAlert => ({
  ...alert,
  id,
  alertKey: `datadog:${monitorId}`,
  provider: "datadog",
  ruleId: monitorId,
  message: truncate(message, MAX_ALERT_MESSAGE_CHARS),
  changedAt: new Date(changedAt),
  labels: tagsToLabels(tags),
  query: query || undefined,
});

export const fromGrafanaAlert = ({
  status,
  url,
  ...alert
}: GrafanaAlertEvent): TriggeredAlert => {
  const normalized = toGrafanaAlert(
    { ...alert, ...(url !== undefined && { generatorURL: url }) },
    status,
  );

  return {
    ...normalized,
    alertKey: `grafana:${alert.fingerprint}`,
    message: truncate(normalized.message, MAX_ALERT_MESSAGE_CHARS),
  };
};

export const computeSkipReason = (
  { labels, query }: Alert,
  returnsData?: boolean,
) => {
  if (GRAFANA_DATA_SOURCE_ALERTS.includes(labels.alertname ?? "")) {
    return `Grafana raised it because the data source of rule "${labels.rulename ?? "unknown"}" returned no data or failed`;
  }

  if (labels.grafana_folder === GRAFANA_INSIGHTS_FOLDER) {
    return "it's an insight Grafana Cloud's Knowledge Graph raised, not one of the repository's own alert rules";
  }

  if (query !== undefined && MISSING_TELEMETRY_QUERY.test(query)) {
    return (
      "its query alerts on telemetry that stopped arriving, which an outage, a broken exporter or a lapsed " +
      "telemetry plan raises as well as a bug"
    );
  }

  if (returnsData === false) {
    return "its rule's query has returned no data since it started firing, so its telemetry stopped arriving";
  }

  return undefined;
};

export const isBelowSeverity = (
  severity: AlertSeverity,
  minimum: AlertSeverity | undefined,
) =>
  minimum !== undefined &&
  ALERT_SEVERITIES.indexOf(severity) < ALERT_SEVERITIES.indexOf(minimum);

const computeInstanceKey = ({ ruleId, labels }: Alert) =>
  `${ruleId}:${JSON.stringify(Object.entries(labels).toSorted(([a], [b]) => a.localeCompare(b)))}`;

export const computeFiringAlerts = (changes: Alert[], alert: Alert) => {
  const latest = new Map(
    changes.map((change) => [computeInstanceKey(change), change]),
  );

  latest.delete(computeInstanceKey(alert));

  return [...latest.values()]
    .filter(
      (change) =>
        change.status === "firing" && computeSkipReason(change) === undefined,
    )
    .toReversed()
    .slice(0, MAX_FIRING_ALERTS);
};

const formatLabels = (labels: Record<string, string>) =>
  Object.entries(labels)
    .map(([name, value]) => `${name}=${value}`)
    .join(", ");

const describeFiringAlert = ({ title, changedAt, severity, labels }: Alert) =>
  `- ${title}, firing since ${changedAt.toISOString()} with ${severity} severity (${formatLabels(labels)})`;

export const toReportedError = (
  {
    id,
    alertKey,
    provider,
    title,
    status,
    severity,
    message,
    changedAt,
    url,
    labels,
    query,
  }: TriggeredAlert,
  firing: Alert[] = [],
): ReportedError => {
  const labelList = formatLabels(labels);

  return {
    source: "alert",
    key: id,
    alertKey,
    url,
    title,
    details: [
      `${PROVIDER_TITLES[provider]} alert ${status} since ${changedAt.toISOString()}, ${severity} severity`,
      ...(message ? [`Message: ${message}`] : []),
      ...(query ? [`Query: ${query}`] : []),
      ...(labelList ? [`Labels: ${labelList}`] : []),
      ...(firing.length > 0
        ? [
            `Also firing in the schedule's scope:\n${firing.map(describeFiringAlert).join("\n")}`,
          ]
        : []),
    ],
  };
};
