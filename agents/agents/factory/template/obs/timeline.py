"""obs timeline: merges the pulled logs, alerts, deploys and Sentry events into one timeline.

Deploys, alerts and Sentry events are listed one by one. Log lines are too many to list, so each
bucket of time is one row with how many lines it holds, how many are errors, and its most common
error line. `--lines` lists the log lines themselves, which `--level`, `--grep`, `--from` and
`--to` narrow.
"""

import json
from collections import Counter

from common import (
    ALERTS,
    DEPLOYS,
    EVENTS,
    LOGS,
    bucket_counts,
    fail,
    first_line,
    is_error,
    iso,
    matching,
    optional_time,
    read_alerts,
    read_deploys,
    read_events,
    read_logs,
    table,
    write_text,
)

MAX_BUCKETS = 60
BUCKET_SECONDS = [1, 5, 10, 30, 60, 300, 600, 1800, 3600, 21600, 86400]


def bucket_seconds(records, asked):
    """Picks the shortest bucket that covers the logs in at most `MAX_BUCKETS` rows, unless one was asked for."""

    if asked:
        return asked

    span = (records[-1]["time"] - records[0]["time"]).total_seconds() if records else 0

    return next((seconds for seconds in BUCKET_SECONDS if span / seconds < MAX_BUCKETS), BUCKET_SECONDS[-1])


def log_buckets(records, seconds):
    """Summarises log lines into one row per bucket: its lines, its errors, and its most common error line."""

    counts = bucket_counts([record["time"] for record in records], seconds)
    rows = {time: {"lines": int(count), "errors": 0, "messages": Counter()} for time, count in counts if count > 0}
    starts = sorted(rows)
    index = 0

    for record in records:
        while index + 1 < len(starts) and starts[index + 1] <= record["time"]:
            index += 1

        if is_error(record["level"]):
            row = rows[starts[index]]
            row["errors"] += 1
            row["messages"][first_line(record["message"], 120)] += 1

    return [
        {
            "time": time,
            "kind": "logs",
            "detail": f"{row['lines']} lines, {row['errors']} errors"
            + (f"; most common: {row['messages'].most_common(1)[0][0]}" if row["messages"] else ""),
        }
        for time, row in rows.items()
    ]


def log_lines(records):
    return [
        {
            "time": record["time"],
            "kind": "log",
            "detail": " ".join(part for part in [str(record["level"] or ""), str(record["service"] or ""), first_line(record["message"])] if part),
        }
        for record in records
    ]


def alert_rows(start, end):
    return [
        {
            "time": alert["time"],
            "kind": "alert",
            "detail": " ".join(part for part in [alert.get("status", ""), alert.get("severity", ""), alert.get("title", "")] if part),
        }
        for alert in read_alerts(start=start, end=end)
    ]


def deploy_rows(start, end):
    return [
        {
            "time": deploy["time"],
            "kind": "deploy",
            "detail": " ".join(part for part in [str(deploy.get("version", "?")), deploy.get("environment") or ""] if part),
        }
        for deploy in read_deploys(start=start, end=end)
    ]


def event_lines(events):
    return [
        {
            "time": event["time"],
            "kind": "error",
            "detail": " ".join(part for part in [first_line(event.get("title", "")), f"release {event['release']}" if event.get("release") else ""] if part),
        }
        for event in events
    ]


def event_buckets(events, seconds):
    """Summarises Sentry events into one row per bucket: how many there were, their title, and their releases."""

    rows = {}

    for event in events:
        start = event["time"].timestamp() // seconds * seconds
        row = rows.setdefault(start, {"time": event["time"], "count": 0, "title": first_line(event.get("title", ""), 120), "releases": []})
        row["count"] += 1

        if event.get("release") and event["release"] not in row["releases"]:
            row["releases"].append(event["release"])

    return [
        {
            "time": row["time"],
            "kind": "errors",
            "detail": f"{row['count']} Sentry events: {row['title']}" + (f"; release {', '.join(row['releases'])}" if row["releases"] else ""),
        }
        for row in rows.values()
    ]


def run(args):
    start, end = optional_time(args.start), optional_time(args.end)

    if args.limit < 1:
        fail("--limit is at least 1")

    if args.bucket is not None and args.bucket < 1:
        fail("--bucket is at least 1 second")

    has_logs = args.logs is not None or any(LOGS.glob("*.jsonl"))
    records = matching(read_logs(args.logs, start, end), args.level, args.grep) if has_logs else []
    events = read_events(start=start, end=end) if EVENTS.exists() else []
    seconds = bucket_seconds(sorted([*records, *events], key=lambda row: row["time"]), args.bucket)
    rows = [*log_lines(records), *event_lines(events)] if args.lines else [*log_buckets(records, seconds), *event_buckets(events, seconds)]

    if ALERTS.exists():
        rows += alert_rows(start, end)

    if DEPLOYS.exists():
        rows += deploy_rows(start, end)

    if not rows:
        fail("there is nothing to put on a timeline; pull logs, alerts, deploys or Sentry events first")

    rows.sort(key=lambda row: (row["time"], row["kind"]))

    if args.out:
        write_text(args.out, "".join(json.dumps({**row, "time": iso(row["time"])}) + "\n" for row in rows))

    shown = rows[: args.limit]

    if args.json:
        print("\n".join(json.dumps({**row, "time": iso(row["time"])}) for row in shown))
    else:
        print(table([(iso(row["time"]), row["kind"], row["detail"]) for row in shown]))

    if len(rows) > len(shown):
        hidden = len(rows) - len(shown)
        print(f"[{hidden} more rows; narrow with --from and --to, raise --limit, or write them all with --out]")

    if args.out:
        print(f"wrote {len(rows)} rows to {args.out}")
