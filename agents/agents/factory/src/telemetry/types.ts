import { z } from "zod";
import { DATADOG_SITES } from "./constants.js";

/**
 * The `fetch` an adapter sends every provider request through. On the platform it's
 * `task.connectionFetch(provider)`, which adds the connection's credentials on the way out, so
 * adapters never hold a key.
 */
export type ProviderFetch = typeof fetch;

export interface ProviderRequestInit {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers?: Record<string, string>;
  body?: string;
}

export type SearchParamValue = string | number | boolean | string[] | undefined;

/** What every adapter is created with: how to reach the provider, and the connection's non-secret settings. */
export interface AdapterOptions<Config> {
  fetch: ProviderFetch;
  config: Config;
}

export type TelemetryProvider = "datadog" | "grafana";

export const datadogConfigSchema = z.object({
  site: z
    .enum(DATADOG_SITES)
    .describe(
      "The Datadog site the organization is on, such as datadoghq.com or datadoghq.eu",
    ),
});

export type DatadogConfig = z.infer<typeof datadogConfigSchema>;

export const grafanaConfigSchema = z.object({
  url: z
    .url({ protocol: /^https$/ })
    .describe("The Grafana instance's URL, such as https://acme.grafana.net"),
  prometheusDatasourceUid: z
    .string()
    .regex(/^[\w-]{1,40}$/)
    .optional()
    .describe("The UID of the Prometheus data source metric queries run on"),
});

export type GrafanaConfig = z.infer<typeof grafanaConfigSchema>;

export type TelemetryConnection =
  | ({ provider: "datadog" } & AdapterOptions<DatadogConfig>)
  | ({ provider: "grafana" } & AdapterOptions<GrafanaConfig>);

export type AlertStatus = "firing" | "resolved";

export type AlertSeverity = "critical" | "warning" | "info";

/** An alert rule's state change, the same whether a webhook pushed it or a reconciliation poll found it. */
export interface Alert {
  /** Identifies this state change of this rule, so pushing and polling it again yields the same id. */
  id: string;
  provider: TelemetryProvider;
  /** The provider's id of the monitor or alert rule that changed state. */
  ruleId: string;
  title: string;
  status: AlertStatus;
  severity: AlertSeverity;
  message: string;
  /** When the rule entered `status`. */
  changedAt: Date;
  url?: string | undefined;
  labels: Record<string, string>;
  query?: string | undefined;
}

export interface MetricQuery {
  /** A query in the provider's own language: Datadog metric queries or PromQL. */
  query: string;
  from: Date;
  to: Date;
}

export type TimeRange = Pick<MetricQuery, "from" | "to">;

export interface RuleInspection {
  query: string | undefined;
  /** Whether the query returned any point over the range, or undefined when the provider can't tell. */
  returnsData: boolean | undefined;
}

export interface MetricPoint {
  timestamp: Date;
  value: number;
}

export interface MetricSeries {
  name: string;
  labels: Record<string, string>;
  points: MetricPoint[];
}

/** The read-only telemetry operations every provider supports, in provider-neutral terms. */
export interface TelemetryAdapter {
  /**
   * Reads an alert rule's current state.
   *
   * @param ruleId The provider's id of the rule, as in `Alert.ruleId`.
   * @return The rule's latest state change.
   */
  getAlert(ruleId: string): Promise<Alert>;

  /**
   * Reads what an alert rule queries, and whether that query returns data over a range, such as to tell a rule
   * that fired because its telemetry stopped arriving from one that fired on what its telemetry shows.
   *
   * @param ruleId The provider's id of the rule, as in `Alert.ruleId`.
   * @param range The range to run the rule's query over.
   * @return The rule's query, and whether it returned any point over the range.
   */
  inspectRule(ruleId: string, range: TimeRange): Promise<RuleInspection>;

  /**
   * Lists the state changes of every alert rule since a time.
   *
   * @param since The earliest change to include.
   * @param scope The provider's filter of the rules to include, such as Datadog tags or Alertmanager matchers.
   * @return The changes, oldest first.
   */
  listAlerts(since: Date, scope?: string): Promise<Alert[]>;

  /**
   * Queries a metric's time series.
   *
   * @param query The provider's query and the time range to read.
   * @return One series per group the query returns, each with its points oldest first.
   */
  queryMetric(query: MetricQuery): Promise<MetricSeries[]>;
}

export interface DatadogTransitionState {
  status: AlertStatus;
  severity: AlertSeverity;
}

export interface DatadogMonitor {
  id: number;
  name: string;
  message?: string;
  query: string;
  tags?: string[];
  overall_state?: string;
  overall_state_modified?: string | null;
}

export interface DatadogEventsListResponse {
  data: DatadogEvent[];
  meta?: { page?: { after?: string } };
}

export interface DatadogEvent {
  id: string;
  attributes: {
    timestamp: string;
    message?: string;
    tags?: string[];
    attributes?: DatadogEventAttributes;
  };
}

export interface DatadogEventAttributes {
  title?: string;
  evt?: { id?: string };
  monitor?: {
    id?: number;
    name?: string;
    query?: string;
    transition?: { transition_type?: string };
  };
}

export interface DatadogMetricsQueryResponse {
  status?: string;
  error?: string;
  series?: DatadogMetricSeries[];
}

export interface DatadogMetricSeries {
  expression?: string;
  metric?: string;
  tag_set?: string[];
  pointlist?: [number, number | null][];
}

/** What Grafana's Alertmanager API and the SDK's Grafana alert events both say about an alert. */
export interface GrafanaAlertInstance {
  labels: Record<string, string>;
  annotations: Record<string, string>;
  startsAt: string;
  endsAt: string;
  fingerprint: string;
  generatorURL?: string;
}

export interface GrafanaAlertRule {
  uid: string;
  title: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  data: { datasourceUid: string; model: { expr?: string } }[];
  updated?: string;
}

export type GrafanaMatchOperator = "=" | "!=" | "=~" | "!~";

export type GrafanaMatcher = [
  label: string,
  operator: GrafanaMatchOperator,
  value: string,
];

/** A notification policy. Grafana has more settings, which are kept as they are. */
export interface GrafanaRoute {
  receiver?: string;
  object_matchers?: GrafanaMatcher[];
  continue?: boolean;
  routes?: GrafanaRoute[];
  [setting: string]: unknown;
}

export interface PrometheusRangeResponse {
  data: {
    result: { metric: Record<string, string>; values: [number, string][] }[];
  };
}
