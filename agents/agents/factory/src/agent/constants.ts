import type { Price } from "@agentjam/sdk";

export const AGENT_NAME = "factory";

export const AGENT_ADDRESS = `agentjam/${AGENT_NAME}`;

export const INVESTIGATE_BUG_REPORT_SKILL_NAME = "Investigate Bug Report";

export const WORK_ASSIGNED_ISSUES_SKILL_NAME = "Work Assigned Issues";

export const WORK_ASSIGNED_JIRA_ISSUES_SKILL_NAME = "Work Assigned Jira Issues";

export const FIX_SENTRY_ERRORS_SKILL_NAME = "Fix Sentry Errors";

export const FIX_PAGERDUTY_INCIDENTS_SKILL_NAME = "Fix PagerDuty Incidents";

export const FIX_DATADOG_ALERTS_SKILL_NAME = "Fix Datadog Alerts";

export const FIX_GRAFANA_ALERTS_SKILL_NAME = "Fix Grafana Alerts";

export const SEARCH_SPLUNK_LOGS_SKILL_NAME = "Search Splunk Logs";

export const SEARCH_POSTHOG_LOGS_SKILL_NAME = "Search PostHog Logs";

export const SEARCH_DATADOG_LOGS_SKILL_NAME = "Search Datadog Logs";

export const BUILD_FEATURE_SKILL_NAME = "Build Feature";

export const WRITE_POSTMORTEM_SKILL_NAME = "Write Postmortem";

export const VERIFY_FIX_SKILL_NAME = "Verify Fix";

export const IMPROVE_OBSERVABILITY_SKILL_NAME = "Improve Observability";

export const TRIAGE_BACKLOG_SKILL_NAME = "Triage Backlog";

export const WATCH_DEPLOYS_SKILL_NAME = "Watch Deploys";

export const WATCH_SENTRY_DEPLOYS_SKILL_NAME = "Watch Sentry Deploys";

export const WATCH_DATADOG_DEPLOYS_SKILL_NAME = "Watch Datadog Deploys";

export const RELIABILITY_DIGEST_SKILL_NAME = "Reliability Digest";

export const MARKUP_BPS = 500;

export const SKILL_PRICE: Price = {
  model: "cost_plus",
  currency: "usd",
  markupBps: MARKUP_BPS,
};
