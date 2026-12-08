import { truncate } from "@agentjam/lib-utils";
import {
  defineTrigger,
  type TriggerActivation,
  type TriggerContext,
  type TriggerSchedule,
} from "@agentjam/sdk";
import { pagerdutyTriggers } from "@agentjam/sdk/pagerduty";
import { pagerDutyOAuth } from "../connections/constants.js";
import type { ReportedError } from "../errors/types.js";
import { PagerDutyCommands, PagerDutyWatchCommands } from "./commands.js";
import {
  INCIDENT_TRIGGERED,
  MAX_ALERT_DETAILS_CHARS,
  MAX_SHOWN_ALERTS,
} from "./constants.js";
import {
  pagerDutyIncidentEventSchema,
  pagerDutyTriggerConfigSchema,
  type PagerDutyAlert,
  type PagerDutyIncidentEvent,
  type PagerDutyTriggerConfig,
} from "./types.js";

class Services {
  public incidentTrigger() {
    return defineTrigger({
      description: "A PagerDuty service triggers an incident",
      config: pagerDutyTriggerConfigSchema,
      event: pagerDutyIncidentEventSchema,
      onScheduleActive: (schedule, context) =>
        this.watchIncidents(schedule, context),
    });
  }

  public receivesWebhooks() {
    return Boolean(
      process.env.PAGERDUTY_WEBHOOK_URL && process.env.WEBHOOK_SECRET,
    );
  }

  public async watchIncidents(
    schedule: TriggerSchedule<PagerDutyTriggerConfig>,
    context: TriggerContext<PagerDutyIncidentEvent>,
  ): Promise<TriggerActivation | void> {
    const { serviceId } = schedule.config;
    const url = process.env.PAGERDUTY_WEBHOOK_URL;
    const secret = process.env.WEBHOOK_SECRET;

    if (!url || !secret) {
      throw new Error(
        "PAGERDUTY_WEBHOOK_URL and WEBHOOK_SECRET must be set to watch PagerDuty incidents",
      );
    }

    await this.retireWatch(schedule.id, context);

    return pagerdutyTriggers(pagerDutyOAuth, {
      url,
      secret,
    }).incident.onScheduleActive(
      {
        ...schedule,
        config: { service: serviceId, events: [INCIDENT_TRIGGERED] },
      },
      context,
    );
  }

  public async loadError(
    token: string,
    incidentId: string,
  ): Promise<ReportedError> {
    const [incident, alerts] = await Promise.all([
      PagerDutyCommands.getIncident(token, incidentId),
      PagerDutyCommands.listAlerts(token, incidentId),
    ]);

    const alertDetails = alerts
      .slice(0, MAX_SHOWN_ALERTS)
      .map((alert) => this.renderAlert(alert));

    return {
      source: "error",
      key: `pagerduty:${incident.id}`,
      url: incident.html_url,
      title: incident.title,
      details: [
        `PagerDuty incident #${incident.incident_number}, ${incident.status}` +
          (incident.urgency === undefined
            ? ""
            : `, ${incident.urgency} urgency`),
        `Service: ${incident.service.summary ?? incident.service.id}`,
      ],
      stackTrace:
        alertDetails.join("\n\n") || "The incident's alerts carry no details.",
    };
  }

  private async retireWatch(scheduleId: string, context: TriggerContext) {
    const watch = await PagerDutyWatchCommands.find(scheduleId);

    if (watch === null) {
      return;
    }

    if (watch.subscriptionId !== undefined) {
      try {
        await PagerDutyCommands.deleteWebhookSubscription(
          await context.credentials(pagerDutyOAuth),
          watch.subscriptionId,
        );
      } catch (error) {
        console.error(
          `Couldn't delete PagerDuty webhook subscription ${watch.subscriptionId} of schedule ${scheduleId}`,
          error,
        );
      }
    }

    await PagerDutyWatchCommands.remove(scheduleId);
  }

  private renderAlert({ summary, body }: PagerDutyAlert) {
    const details = body?.details ?? body?.cef_details?.details;

    if (details === undefined || details === null) {
      return summary;
    }

    const text =
      typeof details === "string" ? details : JSON.stringify(details, null, 2);

    return `${summary}\n${truncate(text, MAX_ALERT_DETAILS_CHARS)}`;
  }
}

export const PagerDutyServices = new Services();
