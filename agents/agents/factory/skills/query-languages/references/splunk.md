# Splunk search terms

`searchLogs` with the splunk provider takes the search terms of one `search` command. It adds the connection's index in front, puts your terms in brackets, adds the trace id as a quoted string when you give one, and limits the result itself.

## What is refused

A pipe, a square bracket or a backtick outside double quotes is refused before anything is sent, so the query can't run a second command, a subsearch or a macro. That rules out `| stats`, `| rex`, `| timechart` and the rest of SPL's pipeline.

Do that work in the sandbox instead: pull the events with search terms, then count, extract and group with DuckDB. `log-analysis/references/duckdb-recipes.md` has the equivalents.

## Search terms

| To find | Write |
| --- | --- |
| A word anywhere in the event | `timeout` |
| A phrase | `"connection reset by peer"` |
| A field with a value | `status=500` |
| A field that isn't a value | `status!=200` |
| A numeric comparison | `status>=500` |
| One of several values | `status IN (500, 502, 503)` |
| Either of two terms | `error OR exception` |
| Everything but something | `error NOT healthcheck` |
| A prefix | `host=web-*` |
| A source or a type of log | `sourcetype=access_combined`, `source="/var/log/app.log"` |
| Two conditions grouped | `(status>=500 OR "timed out") service=checkout` |

- Terms side by side are joined with AND. `OR`, `AND` and `NOT` are written in capitals.
- Bare words match whole tokens of the raw event, without regard to case. `time` doesn't match `timeout`, and `time*` does.
- Field names are case-sensitive, and field values are not.
- `field=value` works only for fields Splunk extracts for that source type. When a field search returns nothing, search for the value as a bare word or a phrase instead, such as `"status=500"`.
- A pipe inside double quotes is allowed, since it is then text to find.
- Don't give `index=`, `earliest=` or `latest=`: the index comes from the connection and the range from the tool's `from` and `to`.

## What comes back

Each event becomes one row. `message` is the raw event, `level` is its `log_level`, `level` or `severity` field, `service` its `service` field and `traceId` its `trace_id` field, each null when the event has no such field. Every other extracted field is under `attributes`.

When `level` is null for every row, the events carry their level only in the raw text. Match it there in DuckDB, such as `WHERE message LIKE '%ERROR%'`, and pass `--grep` instead of `--level` to the `obs` commands.
