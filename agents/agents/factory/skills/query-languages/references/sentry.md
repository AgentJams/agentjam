# Sentry evidence

Neither Sentry tool takes a query. `listSentryEvents` pulls every event of the issue under investigation, and `listDeploys` with the sentry provider lists the releases of the project the issue is in. The filtering happens in the sandbox.

## What an event row holds

`evidence/sentry/events.jsonl` has one event a line, oldest first.

| Field | Meaning |
| --- | --- |
| `id` | The event's id |
| `timestamp` | When the event was recorded |
| `title` | The error's type and message |
| `message` | The event's message, when it has one beyond the title |
| `release` | The release the event came from, when the project reports releases |
| `environment` | Such as `production` or `staging` |
| `platform` | The language or runtime |
| `culprit` | The function or route Sentry blames |
| `tags` | Every tag of the event, by key |

A field an event lacks is left out of its line, so a column may be missing from the whole file. Name only the columns the pull's samples showed.

The tags are where the detail is. Which ones exist depends on the project, but these are common: `release`, `environment`, `transaction` (the route or job), `url`, `browser`, `os`, `server_name`, `level`, `handled` and `mechanism`. List a file's tag keys before relying on one:

```bash
duckdb -c "SELECT DISTINCT unnest(json_keys(to_json(tags))) AS tag FROM read_json_auto('evidence/sentry/events.jsonl') ORDER BY tag"
```

## Questions the events answer

| Question | Query over the events |
| --- | --- |
| Which release did the error begin with | Group by `release` with the first and last `timestamp` of each. `obs correlate --events` does this and matches it to the deploys |
| Is it one environment | Group by `environment` |
| Is it one route or job | Group by the `transaction` tag |
| Is it one browser, OS or server | Group by that tag. An error that is all one browser is a client problem, and one that is all one server is a host problem |
| Is it handled or a crash | The `handled` tag: `no` means the error escaped the application |
| When did it begin, and is it still going | The first and last `timestamp`, and `obs spike --events` for where the rate changed |

An issue groups events Sentry thinks are one error. When the titles in the file differ, check whether it merged two different failures: `obs fingerprint` on a stack trace from each tells you whether they share frames.

## Releases and deploys

`listDeploys` with the sentry provider writes each release of the project into `evidence/deploys.json`, dated at its last deploy when the project records deploys, and otherwise at when the release was marked released or created. So for a project that doesn't record deploys, the date is when the release was made, which may be earlier than when it went live. Say which it is when the timing is close.

A release's `version` is whatever the project sends, commonly `package@version` or a commit hash. It is the same string as an event's `release`, so the two join exactly.

The earliest release an error appears in is not proof that the release introduced it. Check that the release before it has events of other errors in the same period: if it has none at all, the project may only have begun reporting then.

## Sentry's search syntax

No tool here takes it, but a report may quote a Sentry search, and the engineer may want one to run. It is `key:value` terms joined by spaces.

| To find | Write |
| --- | --- |
| Unresolved issues | `is:unresolved` |
| One release's | `release:checkout@4.2.1` |
| One environment's | `environment:production` |
| A tag with a value | `transaction:/checkout` |
| Not a value | `!browser.name:Chrome` |
| One of several | `release:[checkout@4.2.0, checkout@4.2.1]` |
| First seen in the last day | `firstSeen:-24h` |
| Seen more than a hundred times | `timesSeen:>100` |
| Text in the title or message | `"Cannot read properties of undefined"` |
