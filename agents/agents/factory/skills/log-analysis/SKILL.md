---
name: log-analysis
description: Turning pulled log files into findings. What to pull and how wide, finding when errors began, telling new messages from old noise, counting distinct failures instead of retries, and following one request across services, with DuckDB recipes. Read before the first log query.
---

# Log analysis

Logs answer three questions, in this order: when did it begin, what is new since then, and who does it happen to. Answer each with a query whose output you can quote, not with a line you happened to read.

## Pull wide enough to compare

A pull that holds only the failing minutes can't show what changed. Pull from well before the problem began to after it, so the same query runs on both sides.

| Pull | Why |
| --- | --- |
| The failing service, every level, from an hour before the onset | The baseline: what normal looked like, and the last thing logged before the first error |
| Errors only, over a day or a week | Whether the error is new or has been there all along |
| The services the failing one calls, around the onset | Whether the failure began upstream |
| One trace id from an error line | Everything that request did, across services |

Each pull tells you its row count and whether it reached the start of the range. When a note says it stopped early, the file holds only the newest lines: narrow the query or the range and pull the rest under another name. Never read a first error off a file that was cut short.

## Find when it began

`obs spike --logs --level error` reports where the count of error lines changes level, and `obs timeline` puts log volume beside the alerts and deploys. The onset is where the rate changed, which is often minutes before the alert fired, since an alert waits for its threshold and its evaluation window.

Give the onset to the minute, with the count before and after it. "Errors rose from 0 to 9 a minute at 05:18" is a finding. "Errors appeared around the deploy" is not.

## Tell what is new from what is noise

Most error lines in a system were there last week. The ones that matter appeared at the onset.

- `obs cluster --since <onset> --new-only` groups lines by the template they were printed from and lists the templates never seen before the onset.
- A template whose count rose but which existed before is a symptom worth a hypothesis. A template whose count is flat across the onset is background, however alarming it reads.
- An error that stopped at the onset matters too: a job that no longer runs logs nothing.

## Count failures, not lines

One request retried five times logs five errors. Before reporting a count, decide what one failure is (a trace, an order, a job) and count distinct ones. Report both numbers when they differ, since the gap is itself a finding: it shows retries, and so whether users saw the failure or a retry hid it.

## Follow one request

Pick an error line with a trace id and pull that trace alone. Read it in order across services. The first thing that went wrong is usually not the line that was reported: look for the earliest warning, timeout or unexpected value, and for the last line before a gap.

## Say who it happens to

Split the errors by whatever the lines carry: service, route, status, release, region, customer. A failure that is all one value of something is half diagnosed. A failure spread evenly across everything points at something shared, such as a dependency or the database.

## Quote the evidence

A finding names its file, its query and its numbers. Quote log lines exactly, with their timestamps, and say how many lines the file holds so a reader can see what the query ran over. When you looked for something and found nothing, say what you searched and over which range.

`references/duckdb-recipes.md` has a tested query for each step above.
