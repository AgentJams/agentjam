"""Paths and small helpers shared by the scripts behind `leads`.

The project holds what a prospecting task works on. `leads/` has one JSONL file per search the
agent ran, `work/` what the commands derive from them, `icp.json` the ideal customer profile the
leads are scored against, and `out/` the list that is handed in.
"""

import json
import os
import re
import sys
import unicodedata
from pathlib import Path
from urllib.parse import unquote

# INVARIANT: matches PROJECT_DIR in src/sandbox/constants.ts.
PROJECT = Path(os.environ.get("LEADS_PROJECT", "/home/user/sales/project"))

LEADS = PROJECT / "leads"
WORK = PROJECT / "work"
OUT = PROJECT / "out"
ICP = PROJECT / "icp.json"
RAW = WORK / "raw.jsonl"
DEDUPED = WORK / "deduped.jsonl"
SCORED = WORK / "scored.jsonl"
CUSTOMERS = WORK / "customers.jsonl"
PROSPECTS = OUT / "prospects.jsonl"

LINKEDIN_PROFILE = re.compile(r"linkedin\.com/in/([^/?#]+)", re.IGNORECASE)
COMPANY_SUFFIX = re.compile(r" (inc|incorporated|llc|ltd|limited|corp|corporation|co|company|gmbh|ag|sa|sas|bv|plc|pty|pte)$")
MAX_CELL_CHARS = 48


class Problem(Exception):
    """Something whoever ran the command can fix, reported as one line instead of a traceback."""


def fail(message):
    raise Problem(message)


def relative(path):
    path = Path(path)

    return str(path.relative_to(PROJECT)) if path.is_relative_to(PROJECT) else str(path)


def project_path(path):
    path = Path(path)

    return path if path.is_absolute() else PROJECT / path


def plain(text):
    """Lowercases text and strips its accents, so "José" and "jose" compare equal."""

    decomposed = unicodedata.normalize("NFKD", str(text or ""))

    return "".join(character for character in decomposed if not unicodedata.combining(character)).lower().strip()


def linkedin_key(url):
    """Reads the slug that identifies a LinkedIn profile, whatever subdomain, case or query its URL has."""

    match = LINKEDIN_PROFILE.search(str(url or ""))

    return unquote(match.group(1)).lower() if match else None


def company_key(name):
    """Reduces a company's name to what identifies it, so "Acme, Inc." and "ACME" compare equal."""

    key = " ".join(re.findall(r"[a-z0-9]+", plain(name)))
    stripped = COMPANY_SUFFIX.sub("", key)

    while stripped and stripped != key:
        key, stripped = stripped, COMPANY_SUFFIX.sub("", stripped)

    return key or None


def domain_key(url):
    """Reads the domain from a URL or a bare domain, without its "www."."""

    host = re.sub(r"^[a-z]+://", "", plain(url)).split("/")[0].split("?")[0]
    host = host.removeprefix("www.")

    return host if "." in host else None


def text_of(value):
    """Reads a field as trimmed text, or None when it is missing or blank."""

    if value is None or isinstance(value, (dict, list)):
        return None

    return str(value).strip() or None


def read_json(path):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8-sig"))
    except FileNotFoundError:
        fail(f"There is no file at {relative(path)}")
    except json.JSONDecodeError as error:
        fail(f"{relative(path)} isn't valid JSON: {error}")


def read_jsonl(path):
    """Reads a file of one JSON object per line, skipping blank lines."""

    try:
        lines = Path(path).read_text(encoding="utf-8-sig").splitlines()
    except FileNotFoundError:
        fail(f"There is no file at {relative(path)}")

    rows = []

    for number, line in enumerate(lines, start=1):
        if not line.strip():
            continue

        try:
            row = json.loads(line)
        except json.JSONDecodeError:
            fail(f"Line {number} of {relative(path)} isn't JSON. Each line holds one JSON object")

        if not isinstance(row, dict):
            fail(f"Line {number} of {relative(path)} isn't a JSON object")

        rows.append(row)

    return rows


def write_jsonl(path, rows):
    """Writes one JSON object per line, leaving out the fields that have no value."""

    lines = [json.dumps({key: value for key, value in row.items() if value is not None}, ensure_ascii=False) for row in rows]

    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_text("".join(f"{line}\n" for line in lines), encoding="utf-8")


def cell(value):
    if value is None:
        return ""

    text = ", ".join(str(item) for item in value) if isinstance(value, (list, tuple)) else str(value)
    text = " ".join(text.split())

    return text if len(text) <= MAX_CELL_CHARS else f"{text[: MAX_CELL_CHARS - 1]}…"


def print_table(rows, columns):
    """Prints rows as aligned columns, cutting long values short so a row stays on one line."""

    cells = [[cell(row.get(column)) for column in columns] for row in rows]
    widths = [max([len(column), *(len(line[index]) for line in cells)]) for index, column in enumerate(columns)]

    for line in [list(columns), *cells]:
        print("  ".join(value.ljust(width) for value, width in zip(line, widths)).rstrip())


def plural(count, noun, many=None):
    return f"{count} {noun}" if count == 1 else f"{count} {many or f'{noun}s'}"


def main(handler):
    """Runs a script's entry point, printing a `Problem` as one line and exiting with 1."""

    try:
        handler()
    except Problem as problem:
        print(f"error: {problem}", file=sys.stderr)
        sys.exit(1)
