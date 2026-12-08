import type { TelemetryProvider } from "../telemetry/types.js";

export const ALERT_TRIGGERED_TRIGGER_NAME = "alert_triggered";

export const PROVIDER_TITLES: Record<TelemetryProvider, string> = {
  datadog: "Datadog",
  grafana: "Grafana",
};

export const WEBHOOK_URL_VARIABLES: Record<TelemetryProvider, string> = {
  datadog: "DATADOG_WEBHOOK_URL",
  grafana: "GRAFANA_WEBHOOK_URL",
};

export const MAX_ALERT_MESSAGE_CHARS = 4_000;
