import type { TelemetryProvider } from "../telemetry/types.js";
import type { InvestigationLimit } from "./types.js";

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

const MINUTE_MS = 60_000;

// INVARIANT: every investigation an alert starts counts against its principal's limits on the repository,
// whichever schedule or provider fired it, so a storm of alerts starts one investigation instead of one each.
export const INVESTIGATION_LIMITS: InvestigationLimit[] = [
  { maxInvestigations: 1, windowMs: 15 * MINUTE_MS, window: "15 minutes" },
  { maxInvestigations: 3, windowMs: 60 * MINUTE_MS, window: "hour" },
  { maxInvestigations: 8, windowMs: 24 * 60 * MINUTE_MS, window: "day" },
];

export const INVESTIGATION_TTL_SECONDS = 2 * 24 * 60 * 60;

export const GRAFANA_DATA_SOURCE_ALERTS = [
  "DatasourceNoData",
  "DatasourceError",
];

export const GRAFANA_INSIGHTS_FOLDER = "knowledge-graph";

export const MISSING_TELEMETRY_QUERY = /\babsent(_over_time)?\s*\(/;

export const ALERT_SEVERITIES = ["info", "warning", "critical"] as const;

export const FIRING_ALERTS_LOOKBACK_MS = 24 * 60 * MINUTE_MS;

export const MAX_FIRING_ALERTS = 20;
