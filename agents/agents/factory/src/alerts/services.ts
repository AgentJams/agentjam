import {
  defineTrigger,
  type Agent,
  type EventSource,
  type JsonObject,
  type LabeledContent,
  type ManagedWebhooksOptions,
  type Trigger,
  type TriggerActivation,
  type TriggerContext,
  type TriggerEvent,
  type TriggerSchedule,
} from "@agentjam/sdk";
import { datadogTriggers, datadogWebhooks } from "@agentjam/sdk/datadog";
import { grafanaTriggers, grafanaWebhooks } from "@agentjam/sdk/grafana";
import type { LanguageModel } from "ai";
import { ALERT_CONNECTIONS } from "../connections/constants.js";
import type { ConnectionAccess } from "../connections/types.js";
import { ErrorServices } from "../errors/services.js";
import type { TriggeredTask } from "../incidents/types.js";
import { investigationReport, pullRequestReport } from "../incidents/utils.js";
import { DatadogTelemetryAdapter } from "../telemetry/adapters/datadog.js";
import { createTelemetryAdapter } from "../telemetry/commands.js";
import {
  datadogConfigSchema,
  grafanaConfigSchema,
  type TelemetryAdapter,
  type TelemetryConnection,
  type TelemetryProvider,
} from "../telemetry/types.js";
import { WatermarkCommands } from "../watermarks/commands.js";
import {
  AlertInvestigationCommands,
  AlertScopeCommands,
  AlertWatchCommands,
  LegacySubscriptionCommands,
} from "./commands.js";
import {
  FIRING_ALERTS_LOOKBACK_MS,
  INVESTIGATION_LIMITS,
  PROVIDER_TITLES,
  WEBHOOK_URL_VARIABLES,
} from "./constants.js";
import type { AlertWatch } from "./models.js";
import {
  datadogAlertEventSchema,
  datadogAlertTriggerConfigSchema,
  grafanaAlertEventSchema,
  grafanaAlertTriggerConfigSchema,
  type AlertFixInput,
  type DatadogAlertEvent,
  type GrafanaAlertEvent,
  type TriggeredAlert,
} from "./types.js";
import {
  computeFiringAlerts,
  computeSkipReason,
  fromDatadogAlert,
  fromGrafanaAlert,
  isBelowSeverity,
  isFiringEvent,
  toReportedError,
} from "./utils.js";

class Services {
  public datadogAlertTrigger() {
    return defineTrigger({
      description: "A Datadog monitor whose tags match a scope starts alerting",
      config: datadogAlertTriggerConfigSchema,
      event: datadogAlertEventSchema,
      onScheduleActive: (schedule, context) =>
        this.watchAlerts(
          "datadog",
          schedule.config.scope,
          schedule,
          context,
          (options) =>
            datadogTriggers(ALERT_CONNECTIONS.datadog, options).monitor_alert,
        ),
    });
  }

  public grafanaAlertTrigger() {
    return defineTrigger({
      description: "A Grafana alert whose labels match a scope starts firing",
      config: grafanaAlertTriggerConfigSchema,
      event: grafanaAlertEventSchema,
      onScheduleActive: ({ config: { scope }, ...schedule }, context) =>
        this.watchAlerts(
          "grafana",
          scope,
          { ...schedule, config: { matchers: scope } },
          context,
          (options) =>
            grafanaTriggers(ALERT_CONNECTIONS.grafana, options).alert,
        ),
    });
  }

  public receivesWebhooks(provider: TelemetryProvider) {
    return Boolean(
      process.env[WEBHOOK_URL_VARIABLES[provider]] &&
      process.env.WEBHOOK_SECRET,
    );
  }

  private async watchAlerts<Event extends JsonObject>(
    provider: TelemetryProvider,
    scope: string,
    schedule: TriggerSchedule,
    context: TriggerContext<Event>,
    managedTrigger: (
      options: ManagedWebhooksOptions,
    ) => Trigger<JsonObject, Event>,
  ): Promise<TriggerActivation | void> {
    const url = process.env[WEBHOOK_URL_VARIABLES[provider]];
    const secret = process.env.WEBHOOK_SECRET;

    if (!url || !secret) {
      throw new Error(
        `${WEBHOOK_URL_VARIABLES[provider]} and WEBHOOK_SECRET must be set to watch ${PROVIDER_TITLES[provider]} alerts`,
      );
    }

    await this.retireWatch(schedule.id, context);
    await AlertScopeCommands.set(schedule.id, scope);

    const trigger = managedTrigger({
      url,
      secret,
      watermarks: WatermarkCommands,
    });

    // INVARIANT: the SDK's trigger fires a push and the poll that recovers it under the same id, so the relay
    // starts one run for both.
    const activation = await trigger.onScheduleActive(schedule, {
      ...context,
      fire: async (event: TriggerEvent<Event>) => {
        if (isFiringEvent(event)) {
          await context.fire(event);
        }
      },
    });

    return {
      ...activation,
      stop: async (options) => {
        await activation?.stop?.(options);

        if (options.reason === "ended") {
          await AlertScopeCommands.remove(schedule.id);
        }
      },
    };
  }

  public webhooks(provider: TelemetryProvider, secret: string): EventSource {
    const source = this.providerWebhooks(provider, secret);

    return {
      receive: async (request) => {
        const delivery = await source.receive(request);

        return {
          ...delivery,
          events: delivery.events.filter(
            (pushed) => pushed.type !== "event" || isFiringEvent(pushed.event),
          ),
        };
      },
    };
  }

  public fixDatadogAlert(
    model: LanguageModel,
    task: TriggeredTask<DatadogAlertEvent>,
    agent: Agent,
    input: AlertFixInput,
  ) {
    return this.fixAlert(
      model,
      task,
      agent,
      input,
      fromDatadogAlert(task.event.id, task.event.data),
    );
  }

  public fixGrafanaAlert(
    model: LanguageModel,
    task: TriggeredTask<GrafanaAlertEvent>,
    agent: Agent,
    input: AlertFixInput,
  ) {
    return this.fixAlert(
      model,
      task,
      agent,
      input,
      fromGrafanaAlert(task.event.data),
    );
  }

  /**
   * Fixes the alert a run of Fix Datadog Alerts or Fix Grafana Alerts fired for: reads the alert's telemetry and
   * the logs the input chose for evidence, then has the coder agent investigate and fix it, unless an incident
   * already covers it, the alert says nothing about the code, or the repository's alerts reached their limits.
   *
   * Precondition: the task is a run of the provider's `alert_triggered` schedule, whose skill connects the provider.
   *
   * Postcondition: an alert skipped costs the run nothing, and one held back only its duplicate check.
   *
   * @param model The model that deduplicates the alert and reads the telemetry and logs.
   * @param task The run, whose event carries the alert.
   * @param agent The connected factory agent, which proposes the coder and log search tasks.
   * @param input The schedule's input, with the repository to fix, whether to open a pull request, and the logs to read.
   * @param triggered The alert the run's event carries.
   * @return `investigation.md` and `pull-request.md`, or the incident that already covers the alert.
   */
  private async fixAlert(
    model: LanguageModel,
    task: TriggeredTask<DatadogAlertEvent | GrafanaAlertEvent>,
    agent: Agent,
    input: AlertFixInput,
    triggered: TriggeredAlert,
  ): Promise<LabeledContent[]> {
    const { provider } = triggered;

    if (triggered.status !== "firing") {
      return this.skipAlert(
        task,
        "Only alerts that start firing are investigated",
      );
    }

    if (isBelowSeverity(triggered.severity, input.minSeverity)) {
      return this.skipAlert(
        task,
        `It wasn't investigated, since its ${triggered.severity} severity is below the schedule's minimum, ` +
          input.minSeverity,
      );
    }

    const adapter = createTelemetryAdapter(
      await this.telemetryConnection(provider, task, input),
    );

    const { alert, returnsData } = await this.inspectAlert(triggered, adapter);
    const skipReason = computeSkipReason(alert, returnsData);

    if (skipReason !== undefined) {
      return this.skipAlert(
        task,
        `It wasn't investigated, since ${skipReason}`,
      );
    }

    const telemetry: Partial<Record<TelemetryProvider, TelemetryAdapter>> = {};

    telemetry[provider] = adapter;

    // INVARIANT: only Datadog lists deploys, from the event stream its connection already reads.
    // Grafana's connection allows no annotations, so its investigations have none to match.
    return ErrorServices.fixReportedError(
      model,
      task,
      agent,
      input,
      toReportedError(
        alert,
        await this.listFiringAlerts(task.scheduleId, alert, adapter),
      ),
      {
        telemetry,
        deploys:
          adapter instanceof DatadogTelemetryAdapter
            ? { datadog: adapter }
            : {},
      },
      () => this.admitInvestigation(task.principal, input.repository),
    );
  }

  private skipAlert(task: TriggeredTask<unknown>, reason: string) {
    return [
      investigationReport(`${task.event.summary}. ${reason}.`),
      pullRequestReport("No pull request was opened."),
    ];
  }

  private async inspectAlert(alert: TriggeredAlert, adapter: TelemetryAdapter) {
    if (alert.query !== undefined) {
      return { alert, returnsData: undefined };
    }

    try {
      const { query, returnsData } = await adapter.inspectRule(alert.ruleId, {
        from: alert.changedAt,
        to: new Date(Math.max(Date.now(), alert.changedAt.getTime())),
      });

      return { alert: { ...alert, query }, returnsData };
    } catch (error) {
      console.warn(
        `Couldn't read ${PROVIDER_TITLES[alert.provider]} rule ${alert.ruleId}, so screening the alert without it`,
        error,
      );

      return { alert, returnsData: undefined };
    }
  }

  private async listFiringAlerts(
    scheduleId: string | undefined,
    alert: TriggeredAlert,
    adapter: TelemetryAdapter,
  ) {
    const watched =
      scheduleId === undefined
        ? null
        : await AlertScopeCommands.find(scheduleId);

    if (watched === null) return [];

    try {
      const since = new Date(
        alert.changedAt.getTime() - FIRING_ALERTS_LOOKBACK_MS,
      );

      return computeFiringAlerts(
        await adapter.listAlerts(since, watched.scope),
        alert,
      );
    } catch (error) {
      console.warn(
        `Couldn't list the alerts firing in ${PROVIDER_TITLES[alert.provider]} scope ${watched.scope}`,
        error,
      );

      return [];
    }
  }

  private async admitInvestigation(principal: string, repository: string) {
    // INVARIANT: investigations are ranked by id, so the concurrent runs of one alert storm agree on
    // which of them are within the limits, and only those start.
    const started = await AlertInvestigationCommands.record(
      principal,
      repository,
    );

    for (const {
      maxInvestigations,
      windowMs,
      window,
    } of INVESTIGATION_LIMITS) {
      const since = new Date(started.startedAt.getTime() - windowMs);

      if (
        (await AlertInvestigationCommands.countThrough(started, since)) >
        maxInvestigations
      ) {
        await AlertInvestigationCommands.remove(started._id);

        return (
          `alerts already started ${maxInvestigations} investigation${maxInvestigations === 1 ? "" : "s"} ` +
          `in ${repository} in the last ${window}, the most the factory starts in that time`
        );
      }
    }

    return undefined;
  }

  public async datadogTelemetry({
    connectionFetch,
    connectionConfig,
  }: ConnectionAccess) {
    const connection = ALERT_CONNECTIONS.datadog;

    return new DatadogTelemetryAdapter({
      fetch: connectionFetch(connection),
      config: datadogConfigSchema.parse(await connectionConfig(connection)),
    });
  }

  private providerWebhooks(provider: TelemetryProvider, secret: string) {
    switch (provider) {
      case "datadog":
        return datadogWebhooks({ secret });

      case "grafana":
        return grafanaWebhooks({ secret });

      default: {
        const unknown: never = provider;

        throw new Error(`Unknown alert source: ${String(unknown)}`);
      }
    }
  }

  private async telemetryConnection(
    provider: TelemetryProvider,
    { connectionFetch, connectionConfig }: ConnectionAccess,
    { prometheusDatasourceUid }: AlertFixInput,
  ): Promise<TelemetryConnection> {
    const connection = ALERT_CONNECTIONS[provider];

    switch (provider) {
      case "datadog":
        return {
          provider,
          fetch: connectionFetch(connection),
          config: datadogConfigSchema.parse(await connectionConfig(connection)),
        };

      case "grafana": {
        const { baseUrl } = await connectionConfig(connection);

        return {
          provider,
          fetch: connectionFetch(connection),
          config: grafanaConfigSchema.parse({
            url: baseUrl,
            prometheusDatasourceUid,
          }),
        };
      }

      default: {
        const unknown: never = provider;

        throw new Error(`Unknown telemetry provider: ${String(unknown)}`);
      }
    }
  }

  private async retireWatch(scheduleId: string, context: TriggerContext) {
    const watch = await AlertWatchCommands.find(scheduleId);

    if (watch === null) {
      return;
    }

    if (watch.subscription !== undefined) {
      try {
        await this.removeLegacySubscription(watch, context);
      } catch (error) {
        console.error(
          `Couldn't remove the webhook an earlier version of the factory subscribed for schedule ${scheduleId}, so leaving it`,
          error,
        );
      }
    }

    await AlertWatchCommands.remove(scheduleId);
  }

  private async removeLegacySubscription(
    { provider, config, subscription }: AlertWatch,
    { connectionFetch }: TriggerContext,
  ) {
    const fetch = connectionFetch(ALERT_CONNECTIONS[provider]);
    const resources = subscription?.resources ?? {};

    switch (provider) {
      case "datadog":
        return LegacySubscriptionCommands.removeDatadog(
          fetch,
          datadogConfigSchema.parse(config),
          resources,
        );

      case "grafana":
        return LegacySubscriptionCommands.removeGrafana(
          fetch,
          grafanaConfigSchema.parse(config),
          resources,
        );

      default: {
        const unknown: never = provider;

        throw new Error(`Unknown alert source: ${String(unknown)}`);
      }
    }
  }
}

export const AlertServices = new Services();
