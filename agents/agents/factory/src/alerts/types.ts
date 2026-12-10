import type { Types } from "mongoose";
import { z } from "zod";
import { errorFixInputSchema } from "../errors/types.js";
import { grafanaConfigSchema, type Alert } from "../telemetry/types.js";
import { parseGrafanaMatchers } from "../telemetry/utils.js";
import { ALERT_SEVERITIES } from "./constants.js";
import type { AlertInvestigation } from "./models.js";

export const datadogAlertTriggerConfigSchema = z.object({
  scope: z
    .string()
    .min(1)
    .describe(
      "A monitor notification rule scope such as `service:checkout AND env:prod`, which routes matching " +
        "monitors' alerts to the factory's webhook",
    ),
});

export const grafanaAlertTriggerConfigSchema = z.object({
  scope: z
    .string()
    .min(1)
    .refine((scope) => {
      try {
        parseGrafanaMatchers(scope);

        return true;
      } catch {
        return false;
      }
    }, 'Use Alertmanager label matchers, such as service="checkout",env="prod"')
    .describe(
      'Alertmanager label matchers such as service="checkout",env="prod", which choose the alerts routed to the ' +
        "factory's contact point",
    ),
});

export const alertFixInputSchema = errorFixInputSchema.extend({
  minSeverity: z
    .enum(ALERT_SEVERITIES)
    .optional()
    .describe(
      "The least severe alerts to investigate. Alerts below it are skipped at no cost, and an alert whose rule " +
        "sets no severity counts as critical",
    ),
});

export const grafanaAlertFixInputSchema = alertFixInputSchema.extend({
  prometheusDatasourceUid: grafanaConfigSchema.shape.prometheusDatasourceUid,
});

export type AlertFixInput = z.output<typeof grafanaAlertFixInputSchema>;

const alertStatusSchema = z.enum(["firing", "resolved"]);

/** A monitor's alert as the SDK's `monitor_alert` trigger fires it, from its webhook and its reconciliation poll. */
export const datadogAlertEventSchema = z.object({
  monitorId: z.string(),
  title: z.string(),
  status: alertStatusSchema,
  severity: z.enum(["critical", "warning", "info"]),
  message: z.string(),
  tags: z.array(z.string()),
  query: z.string(),
  url: z.string(),
  changedAt: z.iso.datetime({ offset: true }),
});

export type DatadogAlertEvent = z.infer<typeof datadogAlertEventSchema>;

/** An alert as the SDK's Grafana `alert` trigger fires it, from its webhook and its reconciliation poll. */
export const grafanaAlertEventSchema = z.object({
  status: alertStatusSchema,
  title: z.string(),
  labels: z.record(z.string(), z.string()),
  annotations: z.record(z.string(), z.string()),
  fingerprint: z.string(),
  startsAt: z.string(),
  endsAt: z.string(),
  url: z.string().optional(),
});

export type GrafanaAlertEvent = z.infer<typeof grafanaAlertEventSchema>;

/** An alert a schedule's run fired for, with the key it keeps each time the same rule and labels fire again. */
export type TriggeredAlert = Alert & { alertKey: string };

export interface InvestigationLimit {
  maxInvestigations: number;
  windowMs: number;
  /** The window as the reports name it, such as "hour". */
  window: string;
}

export type AlertInvestigationRecord = AlertInvestigation & {
  _id: Types.ObjectId;
};

/** What an earlier version of the factory subscribed at the provider for a schedule, by the provider's ids. */
export interface AlertSubscription {
  resources: Record<string, string>;
}
