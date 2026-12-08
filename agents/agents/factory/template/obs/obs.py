"""obs: the investigator's command line, for what evidence needs beyond DuckDB, jq and a script.

It reads what the factory pulled into the evidence directory and answers the questions an
incident turns on: what happened in what order (timeline), when a metric or an error rate changed
level (spike), which log templates are new (cluster), whether two stack traces are one bug
(fingerprint), which release an error began with (correlate), and what a chart of it looks like
(chart). Run `obs <command> --help` for a command's options.
"""

import argparse

import chart
import cluster
import correlate
import fingerprint
import spike
import timeline
from common import add_source, main

COMMANDS = {
    "timeline": timeline.run,
    "spike": spike.run,
    "cluster": cluster.run,
    "fingerprint": fingerprint.run,
    "correlate": correlate.run,
    "chart": chart.run,
}


def command(commands, name, summary, *arguments):
    parser = commands.add_parser(name, help=summary, description=summary)

    for flags, options in arguments:
        parser.add_argument(*flags, **options)

    return parser


def parse():
    """Declares every command and reads the one that was run."""

    parser = argparse.ArgumentParser(prog="obs", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True, metavar="command")
    as_json = (["--json"], {"action": "store_true", "help": "print JSON instead of text"})
    start = (["--from"], {"dest": "start", "metavar": "TIME", "help": "leave out what is earlier"})
    end = (["--to"], {"dest": "end", "metavar": "TIME", "help": "leave out what is later"})
    level = (["--level"], {"action": "append", "metavar": "LEVEL", "help": "only log lines of this level; error also keeps the levels above it"})
    grep = (["--grep"], {"metavar": "REGEX", "help": "only log lines whose message matches"})
    min_score = (["--min-score"], {"type": float, "default": 4.0, "help": "how strong a change must be to count, 4 by default"})

    command(
        commands, "timeline", "Merge the pulled logs, alerts, deploys and Sentry events into one timeline, oldest first.",
        (["--logs"], {"nargs": "*", "metavar": "FILE", "help": "the log files to read, every file in evidence/logs by default"}),
        (["--lines"], {"action": "store_true", "help": "list the log lines themselves, instead of one row per bucket of time"}),
        (["--bucket"], {"type": int, "metavar": "SECONDS", "help": "the length of each bucket of log lines, picked to fit by default"}),
        (["--limit"], {"type": int, "default": 200, "help": "the most rows to print, 200 by default"}),
        (["--out"], {"metavar": "FILE", "help": "also write every row as JSON lines, such as evidence/timeline.jsonl"}),
        level, grep, start, end, as_json,
    )

    add_source(command(
        commands, "spike", "Find where a metric, or a count of log lines or Sentry events, changes level.",
        min_score, as_json,
    ))

    command(
        commands, "cluster", "Group log lines by the template they were printed from, the most common first.",
        (["files"], {"nargs": "*", "metavar": "FILE", "help": "the log files to read, every file in evidence/logs by default"}),
        (["--since"], {"metavar": "TIME", "help": "mark the templates first seen at or after this time as new"}),
        (["--new-only"], {"action": "store_true", "help": "list only the templates --since marks as new"}),
        (["--top"], {"type": int, "default": 25, "help": "the most templates to print, 25 by default"}),
        (["--similarity"], {"type": float, "default": 0.4, "help": "how alike two lines must be to share a template, from 0 to 1"}),
        (["--depth"], {"type": int, "default": 4, "help": "how many leading words must match before lines are compared"}),
        (["--out"], {"metavar": "FILE", "help": "also write every template as JSON, such as evidence/clusters.json"}),
        level, grep, start, end, as_json,
    )

    command(
        commands, "fingerprint", "Normalise a stack trace to a hash that stays the same across releases.",
        (["file"], {"nargs": "?", "help": "the file holding the stack trace, or - to read it from standard input"}),
        as_json,
    )

    add_source(command(
        commands, "correlate", "Match the onset of an error to the release that preceded it.",
        (["--onset"], {"metavar": "TIME", "help": "when the error began, instead of finding it in what was pulled"}),
        (["--deploys"], {"metavar": "FILE", "help": "the deploys to match against, evidence/deploys.json by default"}),
        (["--window"], {"type": float, "default": 120.0, "metavar": "MINUTES", "help": "how long before the onset a deploy counts, 120 by default"}),
        min_score, as_json,
    ))

    add_source(command(
        commands, "chart", "Render a metric, or a count of log lines or Sentry events, as a PNG for the report.",
        (["--deploys"], {"action": "store_true", "help": "draw each pulled deploy as a vertical line"}),
        (["--alerts"], {"action": "store_true", "help": "draw each pulled alert as a vertical line"}),
        (["--mark"], {"action": "append", "metavar": "TIME[=LABEL]", "help": "draw a vertical line at a time; repeat for more"}),
        (["--title"], {"help": "the chart's title, the series' names by default"}),
        (["--out"], {"metavar": "FILE", "help": "where to save the PNG, evidence/charts/<title>.png by default"}),
    ))

    return parser.parse_args()


def run():
    args = parse()

    COMMANDS[args.command](args)


if __name__ == "__main__":
    main(run)
