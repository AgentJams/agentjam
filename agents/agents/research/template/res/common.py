"""Paths and small helpers shared by the scripts behind `res`.

The workspace holds the project a research task works in (`project/`: the brief, the ledger, every
saved source, the researchers' notes, the report and what it is exported to) and the skills beside
it. Commands run in the project directory, and every path a command prints is relative to it.
"""

import fcntl
import json
import os
import subprocess
import sys
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

# INVARIANT: these match WORKSPACE_DIR and PROJECT_DIR in src/sandbox/constants.ts.
HOME = Path(os.environ.get("RES_HOME", "/home/user/research"))
PROJECT = HOME / "project"

SOURCES = PROJECT / "sources"
SOURCE_INDEX = SOURCES / "index.json"
QUOTES = SOURCES / "quotes.json"
SEARCHES = SOURCES / "searches"
LOCK = SOURCES / ".lock"

# INVARIANT: the log of a sandbox's searches is kept outside the project, so `res pack` leaves it
# behind and a follow-up task is billed for its own searches alone. It matches SEARCH_LOG_FILE in
# src/sandbox/constants.ts.
SEARCH_LOG = HOME / "usage" / "searches.jsonl"

NOTES = PROJECT / "notes"
CHARTS = PROJECT / "charts"
BROWSE = PROJECT / "browse"
OUT = PROJECT / "out"
REPORT = PROJECT / "report.md"
LEDGER = PROJECT / "ledger.json"
BRIEF = PROJECT / "brief.md"

USER_AGENT = "Mozilla/5.0 (compatible; AgentJamResearch/1.0)"


class Problem(Exception):
    """Something the researcher can fix, reported as one line instead of a traceback."""


def fail(message):
    raise Problem(message)


def now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def read_json(path, default=None):
    path = Path(path)

    if not path.exists():
        return default

    return json.loads(path.read_text(encoding="utf-8"))


def write_text(path, text):
    """Writes a file whole, so a reader never sees half of it: the text goes to a sibling and is renamed over it."""

    path = Path(path)
    draft = path.with_name(f".{path.name}.{os.getpid()}.draft")

    path.parent.mkdir(parents=True, exist_ok=True)
    draft.write_text(text, encoding="utf-8")
    os.replace(draft, path)


def write_json(path, value):
    write_text(path, json.dumps(value, indent=1, ensure_ascii=False) + "\n")


@contextmanager
def locked():
    """Holds the project's one lock, since researchers run `res` side by side and share the source index."""

    LOCK.parent.mkdir(parents=True, exist_ok=True)

    with open(LOCK, "w") as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)

        try:
            yield
        finally:
            fcntl.flock(handle, fcntl.LOCK_UN)


def relative(path):
    path = Path(path).resolve()
    project = PROJECT.resolve()

    return str(path.relative_to(project)) if path.is_relative_to(project) else str(path)


def project_path(path):
    """Resolves a path a researcher typed, relative to where they ran the command."""

    return (Path.cwd() / path).resolve()


def tail(text, limit=1500):
    text = text.strip()

    return text if len(text) <= limit else f"...{text[-limit:]}"


def run(command, cwd=None, timeout=None):
    """Runs a command, returning its output, and reports the end of its error output if it fails."""

    try:
        done = subprocess.run([str(part) for part in command], cwd=cwd, capture_output=True, text=True, timeout=timeout)
    except FileNotFoundError:
        fail(f"{command[0]} isn't installed")

    if done.returncode != 0:
        fail(f"{Path(str(command[0])).name} failed:\n{tail(done.stderr or done.stdout)}")

    return done.stdout


def counted(count, noun):
    return f"{count} {noun}" if count == 1 else f"{count} {noun}s"


def size_note(path):
    size = Path(path).stat().st_size

    return f"{size / 1e6:.1f} MB" if size >= 1e6 else f"{max(1, round(size / 1e3))} KB"


def main(handler):
    """Runs a script's entry point, printing a `Problem` as one line and exiting with 1."""

    try:
        handler()
    except Problem as problem:
        print(f"error: {problem}", file=sys.stderr)
        sys.exit(1)
    except subprocess.TimeoutExpired as expired:
        print(f"error: {Path(str(expired.cmd[0])).name} timed out after {expired.timeout:.0f}s", file=sys.stderr)
        sys.exit(1)
