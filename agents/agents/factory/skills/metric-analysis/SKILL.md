---
name: metric-analysis
description: Reading pulled metric series. Which signals to pull for a service, rates against counts, why a mean hides what a percentile shows, telling a change of level from noise with obs spike, comparing against a baseline, and charting it for the report. Read before querying a metric.
---

# Metric analysis

A metric tells you when something changed and by how much. It rarely tells you why. Use it to fix the onset and the size of the problem, then go to the logs and the deploys for the cause.

## Which signals to pull

Start from the alert's own query, which `getAlert` gives you: it is the metric the problem is defined by, with the right names and tags for this system. Don't guess metric names. Take them from the rule, then vary the query.

For a service that is failing or slow, four signals cover most problems:

| Signal | What it shows | Query for |
| --- | --- | --- |
| Traffic | Whether demand changed | Requests a second, by route |
| Errors | Whether more requests fail | Failed requests as a share of all requests, by status |
| Latency | Whether requests got slower | A high percentile, such as p95 or p99, and the median beside it |
| Saturation | Whether a resource ran out | CPU, memory, connections in use against their limit, queue length |

Pull the same query split by one tag at a time: by host, by version, by route, by region. A change that is all in one series is half diagnosed.

## Rates, not counts

A count of errors rises whenever traffic rises. Divide by the requests to get a rate, and compare rates. When only counts are available, pull the traffic too and say whether the two moved together.

## Percentiles, not means

A mean hides a slow tail: one request in a hundred taking ten seconds barely moves it. Read latency as a high percentile with the median beside it.

| Median | High percentile | Reading |
| --- | --- | --- |
| Flat | Up | Some requests are slow: one route, one customer, one host, or a slow dependency on one path |
| Up | Up | Every request is slower: a shared resource, such as the database, the CPU or a lock |
| Flat | Flat | Latency isn't the problem, whatever the report says |

Percentiles of separate series can't be averaged into one. Query the percentile over the group you want instead.

## A change of level, or noise

`obs spike --metric evidence/metrics/<name>.csv` reports where a series changes level, with the mean before and after and a score for how strong the change is. A change it doesn't report at the default score is usually within the series' own noise. Lower `--min-score` only with a reason, and say that you did.

Tell three shapes apart, since each points somewhere else:

| Shape | Usual meaning |
| --- | --- |
| A step that stays | Something changed and stayed changed: a deploy, a config, a migration |
| A spike that returns | A burst of load, a retry storm, a restart, a slow dependency that recovered |
| A slope | Something filling up or leaking: memory, disk, a queue, a connection pool |

## Compare against a baseline

A number means little alone. Pull the hour before the onset, and when the system has a daily rhythm, the same hour of the day before. A latency that looks high at nine in the morning may be what nine in the morning always looks like.

## What a series can mislead about

- The step between points is the rollup, and it grows with the range. A one-minute spike vanishes at a five-minute step, so pull a short range around the onset as well as a long one.
- A gap is not a zero. A series with no points may mean the service stopped reporting, which is itself a finding.
- A series that begins or ends inside the range marks a host or a version that appeared or went away. Check it against the deploys.
- The alert's time is later than the onset, since a rule waits for its threshold and its window.

## Chart it

`obs chart --metric evidence/metrics/<name>.csv --deploys --alerts` draws the series with each deploy and alert as a vertical line, and saves a PNG beside the evidence. Look at it: a chart shows a shape that numbers hide. Mark the onset you found with `--mark <time>=onset` so the engineer sees what you mean.

`log-analysis/references/duckdb-recipes.md` has queries for a metric's level before and after a time, and for its outliers.
