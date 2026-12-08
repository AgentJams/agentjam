import { pagerdutyIncidentEvents } from "@agentjam/sdk/pagerduty";
import { z } from "zod";
import { SERVICE_ID_PATTERN } from "./constants.js";

export const pagerDutyTriggerConfigSchema = z.object({
  serviceId: z
    .string()
    .regex(SERVICE_ID_PATTERN)
    .describe(
      "The id of the PagerDuty service whose triggered incidents to fix, such as PABC123",
    ),
});

export type PagerDutyTriggerConfig = z.output<
  typeof pagerDutyTriggerConfigSchema
>;

/** An incident's change as the SDK's PagerDuty `incident` trigger fires it, naming the incident by its id. */
export const pagerDutyIncidentEventSchema = z.object({
  eventType: z.enum(pagerdutyIncidentEvents),
  occurredAt: z.string(),
  agent: z.string().nullable(),
  incident: z.object({ id: z.string() }),
});

export type PagerDutyIncidentEvent = z.infer<
  typeof pagerDutyIncidentEventSchema
>;

export interface PagerDutyReference {
  id: string;
  summary?: string;
}

export interface PagerDutyIncident {
  id: string;
  incident_number: number;
  title: string;
  html_url: string;
  status: string;
  urgency?: string;
  created_at: string;
  service: PagerDutyReference;
}

export interface PagerDutyAlert {
  id: string;
  summary: string;
  body?: { details?: unknown; cef_details?: { details?: unknown } } | null;
}
