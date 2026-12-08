# PostHog log search

`searchLogs` with the posthog provider searches a PostHog project's logs. Its query is not a language: it is text the log message must contain, matched without regard to case.

## What the query does

| To find | Write |
| --- | --- |
| Messages containing a word | `timeout` |
| Messages containing a phrase | `connection reset by peer` |
| One trace's logs | Leave the query out and give the trace id as `traceId` |
| Everything in the range | Leave the query out |

- The whole query is one piece of text. `error timeout` finds messages containing exactly that, not messages with both words, and there is no AND, OR or NOT.
- Quotes are searched for as quotes, so don't add them around a phrase.
- The query can't filter by level, service or attribute. Pull the range and filter in the sandbox.

## Working around a text-only search

Pull broadly, then narrow with DuckDB over the file:

- By level: `WHERE level = 'error'`. `level` is the log's severity text, so check the values a file holds before filtering, since they may be upper case.
- By service: `WHERE service = 'checkout'`. `service` is the log's `service.name` resource attribute.
- By attribute: resource attributes and log attributes are merged under `attributes`, where a log attribute wins over a resource attribute of the same name.

A busy project over a long range is a large pull. When the pull's note says it stopped early, shorten the range and pull it in pieces under different names, and read them together with a `*.jsonl` pattern.

## Trace ids

A log with no trace has an all-zero trace id in PostHog, which the pull writes as null. So `traceId IS NOT NULL` selects the logs that belong to a traced request.
