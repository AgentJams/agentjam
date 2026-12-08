"""`leads`: the command a prospecting task works through.

Searches land in `leads/*.jsonl`, one row per person found. The commands here turn them into the
list that is handed in: `dedupe` merges the people found more than once, `score` scores each
against `icp.json`, and `select` writes the best to `out/prospects.jsonl`. `sql` answers anything
else about the tables.
"""

import argparse
from collections import Counter

import crm
import customers
import rubric
import tables
from common import CUSTOMERS, DEDUPED, ICP, LEADS, OUT, PROSPECTS, SCORED, main, plural, read_jsonl, relative

DEFAULT_LIMIT = 10
DEFAULT_MIN_SCORE = 45
DEFAULT_PER_COMPANY = 2
DEFAULT_SOURCE = "AgentJam sales agent"


def command(commands, name, summary, *arguments):
    parser = commands.add_parser(name, help=summary, description=summary)

    for flags, options in arguments:
        parser.add_argument(*flags, **options)


def parse():
    parser = argparse.ArgumentParser(prog="leads", description="Turn search results into a scored, deduplicated prospect list.")
    commands = parser.add_subparsers(dest="command", required=True)

    command(commands, "status", "Show the searches so far and how far the list has got.")
    command(commands, "dedupe", "Merge the people found by more than one search into work/deduped.jsonl.")
    command(commands, "score", "Score every deduped lead against icp.json into work/scored.jsonl.")
    command(
        commands, "select", "Write the best-scoring leads to out/prospects.jsonl, each with a rationale.",
        (["--limit"], {"type": int, "default": DEFAULT_LIMIT, "help": "the most prospects to pick"}),
        (["--min-score"], {"type": int, "default": DEFAULT_MIN_SCORE, "help": "the lowest score to accept, 0 to 100"}),
        (["--per-company"], {"type": int, "default": DEFAULT_PER_COMPANY, "help": "the most prospects from one company"}),
        (["--where"], {"help": "a SQL condition over the scored table, e.g. \"seniority in ('vp', 'director')\""}),
        (["--output"], {"help": "the file to write; out/prospects.jsonl by default"}),
    )
    command(
        commands, "sql", "Run one SQL query over the tables: raw, deduped, scored, prospects, customers.",
        (["query"], {}),
        (["--output"], {"help": "write every row to this JSONL file instead of printing"}),
        (["--limit"], {"type": int, "default": tables.MAX_PRINTED_ROWS, "help": "the most rows to print"}),
    )
    command(commands, "customers", "Read a customer list (CSV, XLSX or JSON), profile it, and draft icp.json from it.", (["file"], {}))
    command(
        commands, "export", "Write a prospect list (JSON or JSONL) as a CRM-ready CSV and XLSX.",
        (["file"], {}),
        (["--csv"], {"default": OUT / "prospects.csv", "help": "the CSV to write; out/prospects.csv by default"}),
        (["--xlsx"], {"default": OUT / "prospects.xlsx", "help": "the XLSX to write; out/prospects.xlsx by default"}),
        (["--source"], {"default": DEFAULT_SOURCE, "help": "what to put in the Lead Source column"}),
    )

    return parser.parse_args()


def count_rows(path):
    return len(read_jsonl(path)) if path.exists() else None


def status():
    """Prints each search's file with its row count, then how many leads each later step holds."""

    files = sorted(LEADS.glob("*.jsonl"))

    print(f"{plural(len(files), 'search', 'searches')} in {relative(LEADS)}/:")

    for path in files:
        rows = read_jsonl(path)
        queries = sorted({row.get("query") for row in rows if row.get("query")})
        searched = f' for "{queries[0]}"' if queries else ""

        print(f"  {relative(path)}: {plural(len(rows), 'row')}{searched}")

    print(f"{relative(ICP)}: {'written' if ICP.exists() else 'missing; write it before scoring'}")

    for path, step in ((CUSTOMERS, "leads customers <file>"), (DEDUPED, "leads dedupe"), (SCORED, "leads score"), (PROSPECTS, "leads select")):
        count = count_rows(path)

        if path == CUSTOMERS and count is None:
            continue

        print(f"{relative(path)}: {plural(count, 'row') if count is not None else f'not made yet (`{step}`)'}")

    if SCORED.exists():
        grades = Counter(row.get("grade") for row in read_jsonl(SCORED))

        print("grades: " + ", ".join(f"{count} {grade}" for grade, count in sorted(grades.items())))


def dispatch():
    arguments = parse()

    match arguments.command:
        case "status":
            status()
        case "dedupe":
            tables.dedupe()
        case "score":
            rubric.score()
        case "select":
            tables.select(arguments.limit, arguments.min_score, arguments.per_company, arguments.where, arguments.output)
        case "sql":
            tables.sql(arguments.query, arguments.output, arguments.limit)
        case "customers":
            customers.load(arguments.file)
        case "export":
            crm.export(arguments.file, arguments.csv, arguments.xlsx, arguments.source)


if __name__ == "__main__":
    main(dispatch)
