"""The coverage ledger: for each category of the OWASP Web Security Testing Guide, whether it was tested.

Every category starts unset, and the report can't be rendered until each one says plainly whether it
was covered and why, so a report never leaves a reader to guess what wasn't looked at.
"""

import json
import pathlib

import common

COVERAGE_FILE = "coverage.json"
STATUSES = ("covered", "partial", "not-covered", "not-applicable")
UNSET = "unset"
MIN_NOTE_CHARS = 20
CATEGORIES = json.loads((pathlib.Path(__file__).parent / "wstg.json").read_text(encoding="utf-8"))


def category_id(name):
    """A category's id from however it was written: WSTG-SESS, sess or SESS."""

    wanted = name.upper() if name.upper().startswith("WSTG-") else f"WSTG-{name.upper()}"

    if wanted not in [category["id"] for category in CATEGORIES]:
        raise common.Problem(f"{name} isn't a category; the categories are {', '.join(category['id'] for category in CATEGORIES)}")

    return wanted


def stated(row):
    """Whether a saved row states a category's coverage the way `sec coverage set` would have."""

    return isinstance(row, dict) and row.get("status") in STATUSES and isinstance(row.get("note"), str) and len(row["note"].strip()) >= MIN_NOTE_CHARS


def load():
    """Every category's row, in the guide's order. A row that was never set, or was edited into something else, is unset."""

    data = common.read_json(COVERAGE_FILE, default={"rows": []})
    rows = data.get("rows") if isinstance(data, dict) else None
    saved = {row.get("id"): row for row in rows if stated(row)} if isinstance(rows, list) else {}

    return [
        {"id": category["id"], "name": category["name"], "status": saved[category["id"]]["status"], "note": saved[category["id"]]["note"].strip()}
        if category["id"] in saved
        else {"id": category["id"], "name": category["name"], "status": UNSET, "note": ""}
        for category in CATEGORIES
    ]


def set_status(name, status, note):
    """States whether one category was covered, with a note saying what was tested or why it wasn't."""

    if status not in STATUSES:
        raise common.Problem(f"{status} isn't a status; use one of {', '.join(STATUSES)}")

    if len(note.strip()) < MIN_NOTE_CHARS:
        raise common.Problem("Say in a sentence what was tested, or why it wasn't")

    rows = load()
    row = next(row for row in rows if row["id"] == category_id(name))
    row.update(status=status, note=note.strip())
    common.write_json(COVERAGE_FILE, {"rows": rows})

    return row


def unset(rows):
    return [row["id"] for row in rows if row["status"] == UNSET]


def table(rows):
    return "\n".join(f"{row['id']}  {row['status']:<14}  {row['name']}{': ' + row['note'] if row['note'] else ''}" for row in rows)
