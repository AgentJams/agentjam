import {
  GRAFANA_EXPRESSION_DATASOURCE,
  GRAFANA_GENERATOR_URL_RULE_UID,
  GRAFANA_PRIVATE_LABEL_PREFIX,
  GRAFANA_RULE_UID_LABEL,
} from "../constants.js";
import type {
  AdapterOptions,
  Alert,
  AlertSeverity,
  AlertStatus,
  GrafanaAlertInstance,
  GrafanaAlertRule,
  GrafanaConfig,
  GrafanaMatcher,
  MetricQuery,
  MetricSeries,
  PrometheusRangeResponse,
  ProviderFetch,
  RuleInspection,
  TelemetryAdapter,
  TimeRange,
} from "../types.js";
import {
  formatGrafanaMatcher,
  grafanaUrl,
  metricStepSeconds,
  parseGrafanaMatchers,
  requestJson,
  toEpochSeconds,
  withSearchParams,
} from "../utils.js";

const toSeverity = (severity = ""): AlertSeverity => {
  const normalized = severity.toLowerCase();

  return normalized === "warning" || normalized === "info"
    ? normalized
    : "critical";
};

const findDataQuery = ({ data }: GrafanaAlertRule) =>
  data.find(
    ({ datasourceUid }) => datasourceUid !== GRAFANA_EXPRESSION_DATASOURCE,
  );

const publicLabels = (labels: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(labels).filter(
      ([name]) => !name.startsWith(GRAFANA_PRIVATE_LABEL_PREFIX),
    ),
  );

export const toGrafanaAlert = (
  {
    labels,
    annotations,
    startsAt,
    endsAt,
    fingerprint,
    generatorURL,
  }: GrafanaAlertInstance,
  status: AlertStatus,
): Alert => {
  const startedAt = new Date(startsAt);

  return {
    id: `grafana:${fingerprint}:${startedAt.getTime()}:${status}`,
    provider: "grafana",
    ruleId:
      labels[GRAFANA_RULE_UID_LABEL] ??
      generatorURL?.match(GRAFANA_GENERATOR_URL_RULE_UID)?.[1] ??
      fingerprint,
    title: labels.alertname ?? fingerprint,
    status,
    severity: status === "firing" ? toSeverity(labels.severity) : "info",
    message: [annotations.summary, annotations.description]
      .filter(Boolean)
      .join("\n\n"),
    changedAt: status === "firing" ? startedAt : new Date(endsAt),
    url: generatorURL || undefined,
    labels: publicLabels(labels),
  };
};

export class GrafanaTelemetryAdapter implements TelemetryAdapter {
  private readonly fetch: ProviderFetch;

  private readonly config: GrafanaConfig;

  public constructor({ fetch, config }: AdapterOptions<GrafanaConfig>) {
    this.fetch = fetch;
    this.config = config;
  }

  /**
   * Reads an alert rule and whether any of its alerts is firing. When none is, the rule's last
   * update stands in for the change time, since Grafana's Alertmanager forgets resolved alerts.
   *
   * @param ruleUid The rule's UID.
   * @return The rule's earliest firing alert, or the rule as resolved.
   */
  public async getAlert(ruleUid: string): Promise<Alert> {
    const rule = await this.readRule(ruleUid);

    const [firing] = await this.activeAlerts([
      [GRAFANA_RULE_UID_LABEL, "=", rule.uid],
    ]);

    const query = findDataQuery(rule)?.model.expr;

    if (firing !== undefined) {
      return { ...toGrafanaAlert(firing, "firing"), title: rule.title, query };
    }

    const changedAt = new Date(rule.updated ?? 0);

    return {
      id: `grafana:${rule.uid}:${changedAt.getTime()}:resolved`,
      provider: "grafana",
      ruleId: rule.uid,
      title: rule.title,
      status: "resolved",
      severity: "info",
      message: rule.annotations?.summary ?? "",
      changedAt,
      url: grafanaUrl(
        this.config,
        `/alerting/grafana/${rule.uid}/view`,
      ).toString(),
      labels: rule.labels ?? {},
      query,
    };
  }

  public async inspectRule(
    ruleUid: string,
    range: TimeRange,
  ): Promise<RuleInspection> {
    const source = findDataQuery(await this.readRule(ruleUid));
    const query = source?.model.expr;

    if (source === undefined || query === undefined) {
      return { query, returnsData: undefined };
    }

    try {
      const series = await this.queryDataSource(source.datasourceUid, {
        query,
        ...range,
      });

      return {
        query,
        returnsData: series.some(({ points }) => points.length > 0),
      };
    } catch (error) {
      console.warn(
        `Couldn't run the query of Grafana rule ${ruleUid} on data source ${source.datasourceUid}`,
        error,
      );

      return { query, returnsData: undefined };
    }
  }

  public async listAlerts(since: Date, scope = ""): Promise<Alert[]> {
    const alerts = await this.activeAlerts(parseGrafanaMatchers(scope));

    return alerts
      .map((alert) => toGrafanaAlert(alert, "firing"))
      .filter(({ changedAt }) => changedAt >= since)
      .toSorted((a, b) => a.changedAt.getTime() - b.changedAt.getTime());
  }

  public async queryMetric(query: MetricQuery): Promise<MetricSeries[]> {
    const { prometheusDatasourceUid } = this.config;

    if (prometheusDatasourceUid === undefined) {
      throw new Error(
        "This Grafana connection has no Prometheus data source to query",
      );
    }

    return this.queryDataSource(prometheusDatasourceUid, query);
  }

  private readRule(ruleUid: string) {
    return requestJson<GrafanaAlertRule>(
      this.fetch,
      grafanaUrl(
        this.config,
        `/api/v1/provisioning/alert-rules/${encodeURIComponent(ruleUid)}`,
      ),
    );
  }

  private async queryDataSource(
    datasourceUid: string,
    query: MetricQuery,
  ): Promise<MetricSeries[]> {
    const url = withSearchParams(
      grafanaUrl(
        this.config,
        `/api/datasources/proxy/uid/${datasourceUid}/api/v1/query_range`,
      ),
      {
        query: query.query,
        start: toEpochSeconds(query.from),
        end: toEpochSeconds(query.to),
        step: metricStepSeconds(query),
      },
    );

    const { data } = await requestJson<PrometheusRangeResponse>(
      this.fetch,
      url,
    );

    return data.result.map(({ metric: { __name__, ...labels }, values }) => ({
      name: __name__ ?? query.query,
      labels,
      points: values
        .map(([timestamp, value]) => ({
          timestamp: new Date(timestamp * 1000),
          value: Number(value),
        }))
        .filter(({ value }) => Number.isFinite(value)),
    }));
  }

  private activeAlerts(matchers: GrafanaMatcher[]) {
    return requestJson<GrafanaAlertInstance[]>(
      this.fetch,
      withSearchParams(
        grafanaUrl(this.config, "/api/alertmanager/grafana/api/v2/alerts"),
        {
          active: true,
          silenced: false,
          inhibited: false,
          filter: matchers.map(formatGrafanaMatcher),
        },
      ),
    );
  }
}
