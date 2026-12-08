# Datadog queries

Three tools take a Datadog query, each in a different syntax: `searchLogs` takes a log search, `queryMetric` a metric query, and `listDeploys` an event search.

## Log search

`searchLogs` wraps your query in brackets and, when you give a trace id, adds `trace_id:<id>` to it. Leave the query out to pull everything in the range.

| To find | Write |
| --- | --- |
| One service's logs | `service:checkout` |
| Errors of one service | `service:checkout status:error` |
| Several levels | `service:checkout status:(error OR critical OR emergency)` |
| A phrase in the message | `"connection reset by peer"` |
| A word in the message | `timeout` |
| A custom attribute | `@http.status_code:500` |
| A range of a numeric attribute | `@http.status_code:[500 TO 599]` |
| Above a number | `@duration:>1000000000` |
| A prefix or a part of a value | `service:checkout-*`, `@http.url_details.path:*coupon*` |
| Everything but something | `service:checkout -status:info` |
| One environment or version | `env:production version:4.2.1` |

- Terms side by side are joined with AND. `OR` and `AND` are written in capitals, and `-` in front of a term excludes it.
- `service`, `status`, `host`, `source` and `trace_id` are reserved and take no prefix. Tags, such as `env` and `version`, take none either. Every other attribute of a log needs `@` in front, and a search without it matches nothing.
- `@duration` is in nanoseconds, so one second is `1000000000`.
- A value with a space or a special character goes in double quotes, or has the character escaped with a backslash.
- A bare word searches the message only, not the attributes.

In the pulled file, `status` is the row's `level`, and the log's attributes and tags are under `attributes`.

## Metric query

The shape is `<aggregator>:<metric>{<filter>} by {<tags>}`.

| To get | Write |
| --- | --- |
| A gauge averaged over hosts | `avg:system.cpu.user{service:checkout}` |
| The same, one series a host | `avg:system.cpu.user{service:checkout} by {host}` |
| A count as a number each interval | `sum:trace.http.request.errors{service:checkout}.as_count()` |
| A count as a rate a second | `sum:trace.http.request.hits{service:checkout}.as_rate()` |
| An error percentage | `100 * sum:trace.http.request.errors{service:checkout}.as_count() / sum:trace.http.request.hits{service:checkout}.as_count()` |
| A percentile of a distribution | `p99:trace.http.request{service:checkout}` |
| One-minute points | `sum:trace.http.request.hits{service:checkout}.as_count().rollup(sum, 60)` |
| Every source, unfiltered | `avg:system.load.1{*}` |

- The aggregator in front (`avg`, `sum`, `min`, `max`) combines the series of different hosts and tags. Use `sum` for counts and `avg` or `max` for gauges. `avg` of a count across hosts understates it.
- The filter is tags joined by commas, which mean AND: `{service:checkout,env:production}`. `!` in front of a tag excludes it, and `*` is a wildcard.
- `by {tag}` returns one series for each value of the tag. The file's `series` column names each one with its tags.
- Datadog widens the interval between points as the range grows. To see a short spike, query a short range around it, or set the interval with `.rollup(<method>, <seconds>)`.
- Percentile aggregators work only on distribution metrics.
- The metric names above are examples. APM names follow the instrumented operation, and custom metrics are the team's own. Read the alert rule with `getAlert` and start from the names in its query.

A query Datadog rejects comes back as an error naming the problem. A query it accepts but that matches no series comes back with zero rows: check the metric's name and each tag.

## Event search for deploys

`listDeploys` with the datadog provider lists the events an event search finds, and reads each as a deploy: the version from the event's `version` tag, or its title, and the environment from its `env` tag. With no query it searches for `deploy`.

| To find | Write |
| --- | --- |
| Deploy events sent by a source | `source:github deploy` |
| Events tagged for one service | `service:checkout deploy` |
| One environment's | `env:production deploy` |

Teams record deploys differently, and some not at all. When the pull finds none, try the source your pipeline reports under, and if there are still none, say that the deploys couldn't be listed: don't conclude that nothing was deployed.
