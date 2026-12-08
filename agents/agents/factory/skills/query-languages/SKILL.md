---
name: query-languages
description: How to write the "query" each pull tool takes. Datadog log, metric and event searches, Splunk search terms, PostHog log search, PromQL through Grafana, and what a Sentry issue's events hold, with the mistakes that return nothing. Read before a pull whose query you aren't sure of.
---

# Query languages

Each pull tool takes a query in its provider's own language and passes it through. A query that is slightly wrong usually doesn't fail: it matches nothing, and an empty file looks like "no errors". So when a pull returns zero rows, suspect the query before the system.

## Which language a tool takes

| Tool | Provider | The query is | Reference |
| --- | --- | --- | --- |
| `searchLogs` | datadog | Datadog log search syntax | `references/datadog.md` |
| `searchLogs` | splunk | The search terms of one Splunk `search` command, without pipes | `references/splunk.md` |
| `searchLogs` | posthog | Text the message contains | `references/posthog.md` |
| `queryMetric` | datadog | A Datadog metric query | `references/datadog.md` |
| `queryMetric` | grafana | PromQL, on the connection's Prometheus data source | The section below |
| `listDeploys` | datadog | A Datadog event search that finds your deploy events | `references/datadog.md` |
| `listDeploys` | sentry | Nothing: it lists the project's releases | `references/sentry.md` |
| `listSentryEvents` | sentry | Nothing: it pulls every event of the issue | `references/sentry.md` |

Only the tools your task has connections for are offered, so a row may not apply.

## Start broad, then narrow in the sandbox

The providers filter. The sandbox analyses. Pull with the loosest query that keeps the file a sensible size, such as one service over the range, and do the splitting, counting and matching with DuckDB over the file. A narrow provider query is worth it only when the broad one is too large to pull, which the pull's note tells you.

This also keeps the baseline: a pull of `status:error` alone can't show the error rate, since the successes aren't in it.

## When a pull returns nothing

Work through these before concluding there is nothing to find.

1. Drop every filter but the service or the index, over the same range. Rows now mean a filter was wrong.
2. Check the field names against a sample row. A field is `status` in one system and `level` in another, `service` or `service.name`, and a custom field in Datadog needs `@` in front.
3. Check the value's case and exact spelling. `status:Error` and `status:error` aren't the same search in every provider.
4. Check the time range is where you think it is. Times are UTC.
5. Widen the range. The problem may be earlier than reported.

If the broad pull is empty too, say so in the findings: the service logged nothing in the range, or its logs don't reach this provider. Both matter to the engineer.

## PromQL through Grafana

`queryMetric` with the grafana provider runs PromQL as a range query.

| To get | Write |
| --- | --- |
| Requests a second, by status | `sum(rate(http_requests_total{service="checkout"}[5m])) by (code)` |
| The share of requests failing | `sum(rate(http_requests_total{service="checkout",code=~"5.."}[5m])) / sum(rate(http_requests_total{service="checkout"}[5m]))` |
| The 99th percentile latency | `histogram_quantile(0.99, sum(rate(http_request_duration_seconds_bucket{service="checkout"}[5m])) by (le))` |
| A gauge as it is | `process_resident_memory_bytes{service="checkout"}` |
| How often something restarted | `changes(process_start_time_seconds{service="checkout"}[15m])` |

- A counter only goes up, so always wrap it in `rate(...[window])`. A raw counter's chart is a ramp that shows nothing.
- `histogram_quantile` needs the `le` label kept in its `by`, and the rate taken before the sum.
- Label matchers are `=`, `!=`, `=~` and `!~`, and a regular expression must match the whole value.
- The window in `[5m]` should be several times the scrape interval. A short window on a sparse series returns nothing.
- Metric and label names are this system's own. Take them from the alert rule that `getAlert` returns, and vary that query, instead of guessing.
