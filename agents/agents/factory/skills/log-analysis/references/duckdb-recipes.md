# DuckDB recipes for pulled evidence

Run each from the project directory, where `evidence/` is. `duckdb -c "<sql>"` prints a table, and `duckdb -json -c "<sql>"` prints JSON. A query that goes into `evidence/hypotheses.json` must be one command, so keep it to one `duckdb -c`.

Log files are JSON lines with `timestamp`, `level`, `service`, `message`, `traceId`, `id` and `attributes`. Every line has every one of them, null where the provider gave none. `attributes` differs from pull to pull, so read several files together with `union_by_name = true`. Sentry events, alerts and deploys leave out the fields they lack, so name only the columns the pull's samples showed.

## Read

Every log file as one table, with the file each line came from:

```bash
duckdb -c "SELECT filename, count(*) AS lines, min(timestamp) AS first, max(timestamp) AS last FROM read_json_auto('evidence/logs/*.jsonl', filename = true, union_by_name = true) GROUP BY ALL"
```

How much of each level a file holds:

```bash
duckdb -c "SELECT level, count(*) AS lines FROM read_json_auto('evidence/logs/checkout.jsonl') GROUP BY ALL ORDER BY lines DESC"
```

## When it began

Errors per minute, to see the onset. `time_bucket` takes any interval:

```bash
duckdb -c "SELECT time_bucket(INTERVAL 1 MINUTE, timestamp::TIMESTAMP) AS minute, count(*) FILTER (WHERE level = 'error') AS errors, count(*) AS lines FROM read_json_auto('evidence/logs/checkout.jsonl') GROUP BY ALL ORDER BY minute"
```

The first and last time each message was seen, with numbers and ids blanked so one template is one row. `obs cluster` does this better for lines that differ in more than numbers:

```bash
duckdb -c "SELECT regexp_replace(message, '[0-9]+', 'N', 'g') AS template, count(*) AS lines, min(timestamp) AS first, max(timestamp) AS last FROM read_json_auto('evidence/logs/checkout.jsonl') WHERE level = 'error' GROUP BY ALL ORDER BY first"
```

Templates that never appear before a time, which is what a release brought with it:

```bash
duckdb -c "WITH lines AS (SELECT regexp_replace(message, '[0-9]+', 'N', 'g') AS template, timestamp::TIMESTAMP AS seen FROM read_json_auto('evidence/logs/checkout.jsonl')) SELECT template, count(*) AS lines, min(seen) AS first FROM lines GROUP BY ALL HAVING min(seen) >= TIMESTAMP '2026-11-18 05:18:00' ORDER BY lines DESC"
```

## Who it happens to

The share of errors by service, which shows whether the failure is one service's or everyone's:

```bash
duckdb -c "SELECT service, count(*) FILTER (WHERE level = 'error') AS errors, count(*) AS lines, round(100.0 * count(*) FILTER (WHERE level = 'error') / count(*), 1) AS error_percent FROM read_json_auto('evidence/logs/*.jsonl', union_by_name = true) GROUP BY ALL ORDER BY errors DESC"
```

A field out of `attributes`. Convert it to JSON first, so a key some lines lack reads as null instead of failing, and quote a key that has a dot in it, since `$.http.route` would look for `route` inside `http`:

```bash
duckdb -c "SELECT json_extract_string(to_json(attributes), '$.\"http.route\"') AS route, count(*) AS errors FROM read_json_auto('evidence/logs/checkout.jsonl') WHERE level = 'error' GROUP BY ALL ORDER BY errors DESC LIMIT 20"
```

Which keys `attributes` has anywhere in the file. Every line lists every key, null where it has none, so count the lines a key is set on with `count(...)` over the extract above:

```bash
duckdb -c "SELECT DISTINCT unnest(json_keys(to_json(attributes))) AS key FROM read_json_auto('evidence/logs/checkout.jsonl') ORDER BY key"
```

A number out of the message, such as the status and the duration of an access log line:

```bash
duckdb -c "SELECT regexp_extract(message, ' ([0-9]{3}) in ', 1) AS status, count(*) AS requests, round(avg(regexp_extract(message, ' in ([0-9]+)ms', 1)::INTEGER)) AS mean_ms, max(regexp_extract(message, ' in ([0-9]+)ms', 1)::INTEGER) AS max_ms FROM read_json_auto('evidence/logs/checkout.jsonl') WHERE message LIKE '% in %ms' GROUP BY ALL ORDER BY status"
```

## Distinct failures, not retries

Failing traces, counted once each however often a line repeats:

```bash
duckdb -c "SELECT count(*) AS error_lines, count(DISTINCT traceId) AS failing_traces FROM read_json_auto('evidence/logs/*.jsonl', union_by_name = true) WHERE level = 'error'"
```

Everything one trace logged, in order, across services:

```bash
duckdb -c "SELECT timestamp, service, level, message FROM read_json_auto('evidence/logs/*.jsonl', union_by_name = true) WHERE traceId = '1a4f44f9a6511445b9f3635cf88c422b' ORDER BY timestamp"
```

## Before and after

The same count on both sides of a time, such as a deploy. A cause should change the rate, not only be present after it:

```bash
duckdb -c "SELECT timestamp::TIMESTAMP >= TIMESTAMP '2026-11-18 05:18:00' AS after_deploy, count(*) FILTER (WHERE level = 'error') AS errors, count(*) AS lines, round(100.0 * count(*) FILTER (WHERE level = 'error') / count(*), 2) AS error_percent FROM read_json_auto('evidence/logs/checkout.jsonl') GROUP BY ALL ORDER BY after_deploy"
```

## Sentry events and deploys

Events by release, with when each release was first and last seen:

```bash
duckdb -c "SELECT release, count(*) AS events, min(timestamp) AS first, max(timestamp) AS last FROM read_json_auto('evidence/sentry/events.jsonl') GROUP BY ALL ORDER BY first"
```

The newest deploy at or before each error, which names the release each error ran on:

```bash
duckdb -c "SELECT d.version, count(*) AS errors, min(l.timestamp) AS first_error FROM read_json_auto('evidence/logs/checkout.jsonl') l ASOF JOIN read_json_auto('evidence/deploys.json') d ON l.timestamp::TIMESTAMP >= d.deployedAt::TIMESTAMP WHERE l.level = 'error' GROUP BY ALL ORDER BY first_error"
```

## Metrics

A metric file is a CSV of `timestamp,series,value`. Its level before and after a time:

```bash
duckdb -c "SELECT series, timestamp >= TIMESTAMP '2026-11-18 05:18:00' AS after_deploy, count(*) AS points, round(avg(value), 1) AS mean, round(median(value), 1) AS median, round(max(value), 1) AS max FROM read_csv_auto('evidence/metrics/latency.csv') GROUP BY ALL ORDER BY series, after_deploy"
```

The points that stand furthest from the series' own median:

```bash
duckdb -c "WITH points AS (SELECT *, median(value) OVER (PARTITION BY series) AS typical FROM read_csv_auto('evidence/metrics/latency.csv')) SELECT timestamp, series, value, round(value / typical, 1) AS times_typical FROM points ORDER BY value / typical DESC LIMIT 10"
```

## Keeping a result

Write a result beside the evidence when the report quotes it, so it travels in `evidence.zip`:

```bash
duckdb -c "COPY (SELECT time_bucket(INTERVAL 1 MINUTE, timestamp::TIMESTAMP) AS minute, count(*) AS errors FROM read_json_auto('evidence/logs/checkout.jsonl') WHERE level = 'error' GROUP BY ALL ORDER BY minute) TO 'evidence/queries/errors-per-minute.csv' (HEADER)"
```

## When a query fails

| Message | Cause | Fix |
| --- | --- | --- |
| `Referenced column "release" not found` | No row in the file has the field | Leave the column out, and say the evidence doesn't hold it |
| `syntax error at or near` a column alias | The alias is a reserved word, such as `at`, `end` or `order` | Pick another alias |
| `Could not convert string ... to INT32` | `regexp_extract` returned an empty string for a line that doesn't match | Filter to matching lines first with `WHERE message LIKE ...`, or cast with `TRY_CAST` |
| `No files found that match the pattern` | The pull wrote under another name | `ls evidence/logs` |
| The timestamps compare wrongly | They were read as text | Cast with `timestamp::TIMESTAMP` |
