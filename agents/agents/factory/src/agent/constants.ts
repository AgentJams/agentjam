import {
  constructMeteredPrice,
  constructModelRates,
  constructSandboxRate,
} from "@agentjam/lib-costs";
import { DEFAULT_MODEL } from "@agentjam/lib-models";
import { SANDBOX_MEMORY_MIB, SANDBOX_VCPUS } from "../sandbox/constants.js";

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

export const HOLD_CENTS = 50;

const SKILL_PRICE_TERMS = {
  holdCents: HOLD_CENTS,
  rates: [
    ...constructModelRates(DEFAULT_MODEL),
    constructSandboxRate(SANDBOX_VCPUS, SANDBOX_MEMORY_MIB / 1024),
  ],
  note:
    "Raw model and sandbox cost plus what the coder agent's tasks charge, with no markup. The rates " +
    "are the default model's, and other models bill at their own token prices.",
};

export const INCIDENT_PRICE = constructMeteredPrice({
  ...SKILL_PRICE_TERMS,
  typicalCents: { low: 20, high: 300 },
});

export const BUILD_FEATURE_PRICE = constructMeteredPrice({
  ...SKILL_PRICE_TERMS,
  typicalCents: { low: 200, high: 1500 },
});

export const IMPROVE_OBSERVABILITY_PRICE = constructMeteredPrice({
  ...SKILL_PRICE_TERMS,
  typicalCents: { low: 100, high: 400 },
});

export const TRIAGE_BACKLOG_PRICE = constructMeteredPrice({
  ...SKILL_PRICE_TERMS,
  typicalCents: { low: 10, high: 100 },
});

export const DEPLOY_WATCH_PRICE = constructMeteredPrice({
  ...SKILL_PRICE_TERMS,
  typicalCents: { low: 5, high: 300 },
});

export const VERIFY_FIX_PRICE = constructMeteredPrice({
  ...SKILL_PRICE_TERMS,
  typicalCents: { low: 5, high: 50 },
});

export const WRITE_POSTMORTEM_PRICE = constructMeteredPrice({
  ...SKILL_PRICE_TERMS,
  typicalCents: { low: 20, high: 150 },
});

export const RELIABILITY_DIGEST_PRICE = constructMeteredPrice({
  ...SKILL_PRICE_TERMS,
  typicalCents: { low: 0, high: 1 },
});
