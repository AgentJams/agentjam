import { truncate } from "@agentjam/lib-utils";
import type { TriggerEvent } from "@agentjam/sdk";
import type { ReportedError } from "../errors/types.js";
import { toGrafanaAlert } from "../telemetry/adapters/grafana.js";
import type { Alert } from "../telemetry/types.js";
import { tagsToLabels } from "../telemetry/utils.js";
import { MAX_ALERT_MESSAGE_CHARS, PROVIDER_TITLES } from "./constants.js";
import type { DatadogAlertEvent, GrafanaAlertEvent } from "./types.js";

export const isFiringEvent = ({ data }: TriggerEvent) =>
  data?.status === "firing";

export const fromDatadogAlert = (
  id: string,
  { monitorId, message, tags, query, changedAt, ...alert }: DatadogAlertEvent,
): Alert => ({
  ...alert,
  id,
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
}: GrafanaAlertEvent): Alert => {
  const normalized = toGrafanaAlert(
    { ...alert, ...(url !== undefined && { generatorURL: url }) },
    status,
  );

  return {
    ...normalized,
    message: truncate(normalized.message, MAX_ALERT_MESSAGE_CHARS),
  };
};

export const toReportedError = ({
  id,
  provider,
  title,
  status,
  severity,
  message,
  changedAt,
  url,
  labels,
  query,
}: Alert): ReportedError => {
  const labelList = Object.entries(labels)
    .map(([name, value]) => `${name}=${value}`)
    .join(", ");

  return {
    source: "alert",
    key: id,
    url,
    title,
    details: [
      `${PROVIDER_TITLES[provider]} alert ${status} since ${changedAt.toISOString()}, ${severity} severity`,
      ...(message ? [`Message: ${message}`] : []),
      ...(query ? [`Query: ${query}`] : []),
      ...(labelList ? [`Labels: ${labelList}`] : []),
    ],
  };
};
