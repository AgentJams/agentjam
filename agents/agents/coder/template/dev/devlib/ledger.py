"""Reads and adds to the acceptance rows a task's work is held to."""

import json
import re
from pathlib import Path

from .context import DevError, task_dir

LEDGER_FILE = "ledger.json"
ROW_PREFIX = "r"


def ledger_path() -> Path:
    return task_dir() / LEDGER_FILE


def read_rows() -> list[dict]:
    """
    Reads the task's ledger.

    :return: The ledger's rows, or none when the task has no ledger yet.
    :raises DevError: When the file isn't a ledger: JSON with a `rows` list whose entries each have
        a string `id` and `text`.
    """
    try:
        ledger = json.loads(ledger_path().read_text())
    except FileNotFoundError:
        return []
    except ValueError as error:
        raise DevError(f"{ledger_path()} isn't valid JSON: {error}") from error

    rows = ledger.get("rows") if isinstance(ledger, dict) else None
    well_formed = isinstance(rows, list) and all(isinstance(row, dict) and isinstance(row.get("id"), str) and isinstance(row.get("text"), str) for row in rows)

    if not well_formed:
        raise DevError(f'{ledger_path()} must be {{"rows": [{{"id": "r1", "text": "..."}}]}}.')

    return rows


def add_row(text: str) -> dict:
    rows = read_rows()
    numbers = [int(match.group()) for row in rows if (match := re.search(r"\d+$", row["id"]))]
    row = {"id": f"{ROW_PREFIX}{max(numbers, default=0) + 1}", "text": text.strip(), "verdict": "open", "note": None}

    if not row["text"]:
        raise DevError("A row needs text: one observable thing the finished work does.")

    ledger_path().parent.mkdir(parents=True, exist_ok=True)
    ledger_path().write_text(json.dumps({"rows": [*rows, row]}, indent=1) + "\n")

    return row


def describe(rows: list[dict]) -> str:
    if not rows:
        return 'No acceptance rows yet. Add one with: dev ledger add "<what the finished work does>"'

    return "\n".join(f"{row['id']} [{row.get('verdict', 'open')}] {row['text']}" + (f"; note: {row['note']}" if row.get("note") else "") for row in rows)


def run(arguments, _root) -> int:
    if arguments.action == "add":
        if not arguments.text:
            raise DevError('Give the row\'s text: dev ledger add "<what the finished work does>"')

        row = add_row(" ".join(arguments.text))
        print(f"Added {row['id']}: {row['text']}")
    else:
        print(describe(read_rows()))

    return 0
