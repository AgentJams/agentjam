"""Readers and small helpers shared by the commands behind `obs`.

The evidence directory holds what the factory pulled from the observability providers: logs as
JSON lines (`logs/*.jsonl`), metrics as CSV (`metrics/*.csv`), and alerts (`alerts.json`), deploys
(`deploys.json`) and Sentry events (`sentry/events.jsonl`). Every time is read as UTC, and every
command reads the evidence directory of the directory it runs in unless a flag names a file.
"""

import csv
import glob
import json
import os
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

# INVARIANT: these match the paths in src/investigation/constants.ts, where the factory writes the evidence.
EVIDENCE = Path(os.environ.get("OBS_EVIDENCE", "evidence"))
LOGS = EVIDENCE / "logs"
METRICS = EVIDENCE / "metrics"
ALERTS = EVIDENCE / "alerts.json"
DEPLOYS = EVIDENCE / "deploys.json"
EVENTS = EVIDENCE / "sentry" / "events.jsonl"
CHARTS = EVIDENCE / "charts"

EPOCH_MILLISECONDS_FROM = 100_000_000_000
NUMBER = re.compile(r"^-?[0-9]+(?:\.[0-9]+)?$")
ERROR_LEVELS = {"error", "err", "fatal", "critical", "crit", "emergency", "alert", "panic", "severe"}


class Problem(Exception):
    """Something the investigator can fix, reported as one line instead of a traceback."""


def fail(message):
    raise Problem(message)


def main(run):
    """Runs a command, printing a problem as one line and exiting with 2 so a script can tell it from a result."""

    try:
        run()
    except Problem as problem:
        print(f"obs: {problem}", file=sys.stderr)
        sys.exit(2)
    except BrokenPipeError:
        sys.exit(0)


def parse_time(value):
    """Reads a time written as ISO 8601, or as seconds or milliseconds since the epoch, as UTC."""

    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)

    text = str(value).strip()

    if NUMBER.match(text):
        number = float(text)
        seconds = number / 1000 if abs(number) >= EPOCH_MILLISECONDS_FROM else number

        return datetime.fromtimestamp(seconds, tz=timezone.utc)

    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00").replace("z", "+00:00"))
    except ValueError:
        fail(f"{text!r} isn't a time; write it as ISO 8601, such as 2026-11-18T05:12:30Z")

    return (parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)).astimezone(timezone.utc)


def optional_time(value):
    return None if value is None else parse_time(value)


def iso(time):
    text = time.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")
    milliseconds = time.microsecond // 1000

    return f"{text}.{milliseconds:03d}Z" if milliseconds else f"{text}Z"


def minutes(delta):
    return delta.total_seconds() / 60


def in_range(time, start, end):
    return (start is None or time >= start) and (end is None or time <= end)


def read_json(path, kind):
    path = Path(path)

    if not path.exists():
        fail(f"{path} doesn't exist; pull the {kind} first")

    try:
        return json.loads(path.read_text())
    except json.JSONDecodeError as error:
        fail(f"{path} isn't JSON: {error}")


def read_jsonl(path):
    """Reads a file of JSON lines, skipping blank ones."""

    path = Path(path)

    if not path.exists():
        fail(f"{path} doesn't exist")

    rows = []

    with path.open() as lines:
        for number, line in enumerate(lines, start=1):
            if not line.strip():
                continue

            try:
                rows.append(json.loads(line))
            except json.JSONDecodeError as error:
                fail(f"{path} line {number} isn't JSON: {error}")

    return rows


def log_files(patterns):
    """Resolves the log files a command was given, or every pulled log file when it was given none."""

    patterns = patterns or [str(LOGS / "*.jsonl")]
    files = sorted({file for pattern in patterns for file in glob.glob(pattern)})

    if not files:
        fail(f"no log files match {' '.join(patterns)}; pull logs with searchLogs first")

    return files


def is_error(level):
    return str(level or "").lower() in ERROR_LEVELS


def matches_level(level, wanted):
    if not wanted:
        return True

    level = str(level or "").lower()

    return any(level == name or (name == "error" and is_error(level)) for name in wanted)


def read_logs(patterns=None, start=None, end=None):
    """Reads the log records of the pulled files between two times, oldest first."""

    records = []

    for file in log_files(patterns):
        for row in read_jsonl(file):
            if "timestamp" not in row:
                continue

            time = parse_time(row["timestamp"])

            if in_range(time, start, end):
                records.append({
                    "time": time,
                    "level": row.get("level"),
                    "service": row.get("service"),
                    "message": str(row.get("message", "")),
                    "file": Path(file).stem,
                })

    return sorted(records, key=lambda record: record["time"])


def matching(records, levels=None, grep=None):
    """Keeps the log records of the given levels, where "error" also keeps the levels above it, whose message a regular expression matches."""

    wanted = [level.lower() for level in levels or []]

    try:
        pattern = re.compile(grep, re.IGNORECASE) if grep else None
    except re.error as error:
        fail(f"--grep isn't a regular expression: {error}")

    return [
        record
        for record in records
        if matches_level(record["level"], wanted) and (pattern is None or pattern.search(record["message"]))
    ]


def read_alerts(path=None, start=None, end=None):
    alerts = [
        {**alert, "time": parse_time(alert["changedAt"])}
        for alert in read_json(path or ALERTS, "alerts with listAlerts")
        if alert.get("changedAt")
    ]

    return sorted((alert for alert in alerts if in_range(alert["time"], start, end)), key=lambda alert: alert["time"])


def read_deploys(path=None, start=None, end=None):
    deploys = [
        {**deploy, "time": parse_time(deploy["deployedAt"])}
        for deploy in read_json(path or DEPLOYS, "deploys with listDeploys")
        if deploy.get("deployedAt")
    ]

    return sorted((deploy for deploy in deploys if in_range(deploy["time"], start, end)), key=lambda deploy: deploy["time"])


def read_events(path=None, start=None, end=None):
    events = [
        {**event, "time": parse_time(event["timestamp"])}
        for event in read_jsonl(path or EVENTS)
        if event.get("timestamp")
    ]

    return sorted((event for event in events if in_range(event["time"], start, end)), key=lambda event: event["time"])


def read_metric(path, names=None):
    """Reads a metric CSV with the columns timestamp, series and value into each series' points, oldest first."""

    path = Path(path)

    if not path.exists():
        fail(f"{path} doesn't exist; pull the metric with queryMetric first")

    series = {}

    with path.open(newline="") as file:
        rows = csv.DictReader(file)

        if not {"timestamp", "value"} <= set(rows.fieldnames or []):
            fail(f"{path} needs the columns timestamp and value, and has {', '.join(rows.fieldnames or []) or 'none'}")

        for row in rows:
            if row["value"] in ("", None):
                continue

            name = row.get("series") or path.stem
            series.setdefault(name, []).append((parse_time(row["timestamp"]), float(row["value"])))

    if names:
        missing = [name for name in names if name not in series]

        if missing:
            fail(f"{path} has no series {', '.join(missing)}; its series are {', '.join(series) or 'none'}")

        series = {name: series[name] for name in names}

    return {name: sorted(points) for name, points in series.items()}


def bucket_counts(times, seconds, start=None, end=None):
    """Counts times into buckets of equal length, including the empty buckets between the first and the last."""

    if not times and (start is None or end is None):
        return []

    width = timedelta(seconds=seconds)
    first = start or min(times)
    last = end or max(times)
    origin = datetime.fromtimestamp(first.timestamp() // seconds * seconds, tz=timezone.utc)
    counts = [0] * (int((last - origin) / width) + 1)

    for time in times:
        if in_range(time, start, end):
            counts[int((time - origin) / width)] += 1

    return [(origin + index * width, float(count)) for index, count in enumerate(counts)]


def add_source(parser):
    """Adds the flags that pick what a command measures: a metric, or a count of log lines or Sentry events."""

    parser.add_argument("--metric", metavar="FILE", help="a pulled metric, such as evidence/metrics/latency.csv")
    parser.add_argument("--series", action="append", metavar="NAME", help="only this series of the metric; repeat for more")
    parser.add_argument("--logs", nargs="*", metavar="FILE", help="count log lines instead; with no files, every file in evidence/logs")
    parser.add_argument("--events", action="store_true", help="count Sentry events instead")
    parser.add_argument("--level", action="append", metavar="LEVEL", help="count only log lines of this level; error also counts the levels above it")
    parser.add_argument("--grep", metavar="REGEX", help="count only log lines whose message matches")
    parser.add_argument("--bucket", type=int, default=60, metavar="SECONDS", help="the length of each count's bucket, 60 by default")
    parser.add_argument("--from", dest="start", metavar="TIME", help="leave out what is earlier")
    parser.add_argument("--to", dest="end", metavar="TIME", help="leave out what is later")


def read_source(args):
    """Reads what `add_source`'s flags picked as named series of points, oldest first."""

    start, end = optional_time(args.start), optional_time(args.end)
    picked = [args.metric is not None, args.logs is not None, args.events]

    if sum(picked) != 1:
        fail("pick one of --metric FILE, --logs or --events")

    if args.bucket < 1:
        fail("--bucket is at least 1 second")

    if args.metric is not None:
        series = read_metric(args.metric, args.series)

        return {name: [point for point in points if in_range(point[0], start, end)] for name, points in series.items()}

    if args.events:
        times = [event["time"] for event in read_events(start=start, end=end)]

        return {"sentry events": bucket_counts(times, args.bucket, start, end)}

    records = read_logs(args.logs, start, end)
    counted = matching(records, args.level, args.grep)
    name = " ".join(["log lines", *(args.level or []), *([f"/{args.grep}/"] if args.grep else [])])

    if not records:
        return {name: []}

    # INVARIANT: the buckets span every line pulled, not only the lines counted, so the quiet before
    # an error's first line is there for a change to be measured against.
    return {name: bucket_counts([record["time"] for record in counted], args.bucket, start or records[0]["time"], end or records[-1]["time"])}


def first_line(text, limit=160):
    line = next((line.strip() for line in str(text).splitlines() if line.strip()), "")

    return line if len(line) <= limit else f"{line[: limit - 1]}…"


def table(rows):
    """Lays rows out in columns as wide as their widest cell, leaving the last column as long as it is."""

    if not rows:
        return ""

    widths = [max(len(str(row[index])) for row in rows) for index in range(len(rows[0]) - 1)]

    return "\n".join(
        "  ".join([*(str(cell).ljust(width) for cell, width in zip(row, widths)), str(row[-1])]).rstrip() for row in rows
    )


def write_text(path, text):
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_text(text)


def print_json(value):
    print(json.dumps(value, indent=1, default=iso))
