import type { Deploy, DeploySource } from "../../investigation/types.js";
import {
  DATADOG_DEPLOYS_QUERY,
  DATADOG_EVENTS_PAGE_LIMIT,
  DATADOG_FIRING_SEVERITIES,
  DATADOG_TRANSITION_STATES,
  DATADOG_TRANSITIONS_QUERY,
  MAX_PAGES,
} from "../constants.js";
import type {
  AdapterOptions,
  Alert,
  DatadogConfig,
  DatadogEvent,
  DatadogEventsListResponse,
  DatadogMetricSeries,
  DatadogMetricsQueryResponse,
  DatadogMonitor,
  MetricQuery,
  MetricSeries,
  ProviderFetch,
  RuleInspection,
  TelemetryAdapter,
} from "../types.js";
import {
  datadogApiUrl,
  datadogAppUrl,
  requestJson,
  tagsToLabels,
  toEpochSeconds,
  withSearchParams,
} from "../utils.js";

export const datadogAlertId = (monitorId: number | string, eventId: string) =>
  `datadog:${monitorId}:${eventId}`;

export const datadogMonitorUrl = (
  config: DatadogConfig,
  monitorId: number | string,
) => datadogAppUrl(config, `/monitors/${monitorId}`).toString();

const toMetricSeries = ({
  expression,
  metric,
  tag_set = [],
  pointlist = [],
}: DatadogMetricSeries): MetricSeries => ({
  name: expression ?? metric ?? "",
  labels: tagsToLabels(tag_set),
  points: pointlist.flatMap(([timestamp, value]) =>
    value === null ? [] : [{ timestamp: new Date(timestamp), value }],
  ),
});

export class DatadogTelemetryAdapter implements TelemetryAdapter, DeploySource {
  private readonly fetch: ProviderFetch;

  private readonly config: DatadogConfig;

  public constructor({ fetch, config }: AdapterOptions<DatadogConfig>) {
    this.fetch = fetch;
    this.config = config;
  }

  public async getAlert(monitorId: string): Promise<Alert> {
    const monitor = await requestJson<DatadogMonitor>(
      this.fetch,
      datadogApiUrl(
        this.config,
        `/api/v1/monitor/${encodeURIComponent(monitorId)}`,
      ),
    );

    const state = monitor.overall_state ?? "Unknown";
    const firingSeverity = DATADOG_FIRING_SEVERITIES[state];
    const changedAt = new Date(monitor.overall_state_modified ?? 0);

    return {
      id: datadogAlertId(monitor.id, `${state}-${changedAt.getTime()}`),
      provider: "datadog",
      ruleId: String(monitor.id),
      title: monitor.name,
      status: firingSeverity ? "firing" : "resolved",
      severity: firingSeverity ?? "info",
      message: monitor.message ?? "",
      changedAt,
      url: datadogMonitorUrl(this.config, monitor.id),
      labels: tagsToLabels(monitor.tags ?? []),
      query: monitor.query,
    };
  }

  public async inspectRule(monitorId: string): Promise<RuleInspection> {
    const { query } = await this.getAlert(monitorId);

    return { query, returnsData: undefined };
  }

  public async listAlerts(since: Date, scope?: string): Promise<Alert[]> {
    const query = [DATADOG_TRANSITIONS_QUERY, scope && `(${scope})`]
      .filter(Boolean)
      .join(" ");

    return (await this.listEvents(query, since)).flatMap((event) =>
      this.toAlerts(event),
    );
  }

  public async listDeploys(
    since: Date,
    query = DATADOG_DEPLOYS_QUERY,
  ): Promise<Deploy[]> {
    return (await this.listEvents(query, since)).map(({ attributes }) => {
      const labels = tagsToLabels(attributes.tags ?? []);

      return {
        version:
          labels.version ||
          attributes.attributes?.title ||
          attributes.message ||
          "unknown",
        deployedAt: new Date(attributes.timestamp),
        environment: labels.env || undefined,
        source: "datadog",
      };
    });
  }

  public async queryMetric(query: MetricQuery): Promise<MetricSeries[]> {
    const url = withSearchParams(datadogApiUrl(this.config, "/api/v1/query"), {
      query: query.query,
      from: Math.floor(toEpochSeconds(query.from)),
      to: Math.ceil(toEpochSeconds(query.to)),
    });

    const {
      status,
      error,
      series = [],
    } = await requestJson<DatadogMetricsQueryResponse>(this.fetch, url);

    if (status === "error") {
      throw new Error(`Datadog rejected the metric query: ${error}`);
    }

    return series.map(toMetricSeries);
  }

  private async listEvents(query: string, since: Date) {
    const events: DatadogEvent[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < MAX_PAGES; page++) {
      const url = withSearchParams(
        datadogApiUrl(this.config, "/api/v2/events"),
        {
          "filter[query]": query,
          "filter[from]": String(since.getTime()),
          sort: "timestamp",
          "page[limit]": DATADOG_EVENTS_PAGE_LIMIT,
          "page[cursor]": cursor,
        },
      );

      const { data, meta } = await requestJson<DatadogEventsListResponse>(
        this.fetch,
        url,
      );

      events.push(...data);
      cursor = meta?.page?.after;

      if (cursor === undefined) {
        break;
      }
    }

    return events;
  }

  private toAlerts({ attributes }: DatadogEvent): Alert[] {
    const { title, evt, monitor } = attributes.attributes ?? {};

    const state =
      DATADOG_TRANSITION_STATES[monitor?.transition?.transition_type ?? ""];

    if (monitor?.id === undefined || evt?.id === undefined || !state) {
      return [];
    }

    return [
      {
        id: datadogAlertId(monitor.id, evt.id),
        provider: "datadog",
        ruleId: String(monitor.id),
        title: title ?? monitor.name ?? "",
        ...state,
        message: attributes.message ?? "",
        changedAt: new Date(attributes.timestamp),
        url: datadogMonitorUrl(this.config, monitor.id),
        labels: tagsToLabels(attributes.tags ?? []),
        query: monitor.query,
      },
    ];
  }
}
