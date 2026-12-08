import type { AlertSeverity, DatadogTransitionState } from "./types.js";

export const MAX_ERROR_BODY_CHARS = 500;

export const MAX_PAGES = 10;

export const MAX_METRIC_POINTS = 500;

export const MIN_METRIC_STEP_SECONDS = 60;

export const DATADOG_SITES = [
  "datadoghq.com",
  "us3.datadoghq.com",
  "us5.datadoghq.com",
  "datadoghq.eu",
  "ap1.datadoghq.com",
  "ap2.datadoghq.com",
  "uk1.datadoghq.com",
  "ddog-gov.com",
  "us2.ddog-gov.com",
] as const;

export const DATADOG_EVENTS_PAGE_LIMIT = 1_000;

export const DATADOG_TRANSITION_STATES: Record<string, DatadogTransitionState> =
  {
    alert: { status: "firing", severity: "critical" },
    warning: { status: "firing", severity: "warning" },
    "alert recovery": { status: "resolved", severity: "info" },
    "warning recovery": { status: "resolved", severity: "info" },
  };

export const DATADOG_TRANSITIONS_QUERY =
  'source:alert @monitor.transition.transition_type:("alert" OR "warning" OR "alert recovery" OR "warning recovery")';

// WARNING: Datadog has no one tag for a deploy, since each CI integration names its events its own
// way, so this only finds events that say "deploy" and an investigation narrows it with its own query.
export const DATADOG_DEPLOYS_QUERY = "deploy";

export const DATADOG_FIRING_SEVERITIES: Partial<Record<string, AlertSeverity>> =
  {
    Alert: "critical",
    Warn: "warning",
  };

export const DATADOG_WEBHOOKS_PATH =
  "/api/v1/integration/webhooks/configuration/webhooks";

export const DATADOG_CUSTOM_VARIABLES_PATH =
  "/api/v1/integration/webhooks/configuration/custom-variables";

export const DATADOG_NOTIFICATION_RULES_PATH =
  "/api/v2/monitor/notification_rule";

export const GRAFANA_CONTACT_POINTS_PATH =
  "/api/v1/provisioning/contact-points";

export const GRAFANA_POLICIES_PATH = "/api/v1/provisioning/policies";

export const GRAFANA_RULE_UID_LABEL = "__alert_rule_uid__";

export const GRAFANA_EXPRESSION_DATASOURCE = "__expr__";

export const GRAFANA_PRIVATE_LABEL_PREFIX = "__";

export const GRAFANA_GENERATOR_URL_RULE_UID =
  /\/alerting\/(?:grafana\/)?([\w-]+)\/(?:view|edit)/;

export const GRAFANA_MATCHER =
  /([A-Za-z_]\w*)\s*(=~|!~|!=|=)\s*(?:"((?:[^"\\]|\\.)*)"|([^,"]*))/g;

export const GRAFANA_MATCHER_SEPARATORS = /[\s,]/g;

export const GRAFANA_WRITE_HEADERS = {
  "content-type": "application/json",
  "x-disable-provenance": "true",
};
