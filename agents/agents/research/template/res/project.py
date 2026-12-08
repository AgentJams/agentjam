"""Packs the project into one file, and unpacks one, so a later task picks the research up where it stopped.

A pack holds what the research found and decided: the brief, the ledger, every saved source and
recorded quote, the researchers' notes, the data and charts, the report, and the logs. It leaves
out what `res export` makes again from the report in seconds.
"""

import json
import os
import zipfile
from pathlib import Path

from cite import MARKER, prose_lines
from common import BRIEF, LEDGER, NOTES, OUT, PROJECT, REPORT, counted, fail, now, read_json, relative, size_note
from sources import load_index, load_quotes

PACK = OUT / "research-project.zip"
MANIFEST = "research-project.json"
VERSION = 1
KEPT_OUTPUTS = {"report.md", "cite-check.json"}
MAX_UNPACKED_BYTES = 1024**3
MAX_UNPACKED_FILES = 5000
FILE_TYPE_MASK = 0o170000
SYMLINK_TYPE = 0o120000


def left_out(parts):
    """Says whether a file of the project, by the parts of its path, stays out of a pack."""

    if parts[0] == "out":
        return len(parts) != 2 or parts[1] not in KEPT_OUTPUTS

    return any(part == "__pycache__" or part.startswith(".") for part in parts)


def is_link(member):
    return (member.external_attr >> 16) & FILE_TYPE_MASK == SYMLINK_TYPE


def packed_files():
    found = []

    for directory, _, names in os.walk(PROJECT, followlinks=False):
        for name in names:
            path = Path(directory) / name

            if not path.is_symlink() and not left_out(path.relative_to(PROJECT).parts):
                found.append(path)

    return sorted(found)


def pack():
    """Writes the project into `out/research-project.zip`, with a manifest naming what packed it."""

    files = packed_files()

    if not files:
        fail("There is nothing to pack yet")

    PACK.parent.mkdir(parents=True, exist_ok=True)

    with zipfile.ZipFile(PACK, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr(MANIFEST, json.dumps({"version": VERSION, "packed": now(), "files": len(files)}))

        for path in files:
            archive.write(path, path.relative_to(PROJECT).as_posix())

    print(f"Packed {counted(len(files), 'file')} into {relative(PACK)}, {size_note(PACK)}.")


def unpack(path):
    """Lays a pack out as the project, so the research goes on from its sources, notes, ledger and report.

    Postcondition: nothing from the pack is written outside the project.
    Fails when the file isn't a pack this command made, or holds more than a project may.
    """

    if not path.is_file() or not zipfile.is_zipfile(path):
        fail(f"{path.name} isn't a project packed by `res pack`")

    with zipfile.ZipFile(path) as archive:
        if MANIFEST not in archive.namelist():
            fail(f"{path.name} isn't a project packed by `res pack`")

        if json.loads(archive.read(MANIFEST)).get("version") != VERSION:
            fail("This project was packed by another version of `res`, which this one can't open")

        members = [member for member in archive.infolist() if not member.is_dir() and member.filename != MANIFEST]

        if len(members) > MAX_UNPACKED_FILES or sum(member.file_size for member in members) > MAX_UNPACKED_BYTES:
            fail("This project is too large to unpack")

        # WARNING: a pack can come from anyone, so nothing in it may land outside the project, and a
        # link in it is never followed.
        kept = [member for member in members if not left_out(Path(member.filename).parts) and not is_link(member)]

        outside = [member.filename for member in kept if not (PROJECT / member.filename).resolve().is_relative_to(PROJECT.resolve())]

        if outside:
            fail(f"This project holds a file outside itself: {outside[0]}")

        for member in kept:
            archive.extract(member, PROJECT)

    print(f"Unpacked {counted(len(kept), 'file')}.")
    status()


def ledger_rows():
    ledger = read_json(LEDGER, {})

    return ledger.get("rows", []) if isinstance(ledger, dict) else []


def status():
    """Prints where the research stands: the ledger, what is saved, what is written and what is exported."""

    rows = ledger_rows()
    sources = load_index()["sources"]
    notes = sorted(NOTES.glob("*/notes.md"))
    exports = sorted(path for path in OUT.glob("*") if path.is_file() and path.name not in KEPT_OUTPUTS)

    print(f"Brief: {relative(BRIEF)}" if BRIEF.exists() else "Brief: not written yet")
    print(f"Ledger: {counted(len(rows), 'row')}" if rows else "Ledger: not written yet")

    for row in rows:
        print(f"  {row.get('id')} [{row.get('verdict', 'open')}] {row.get('text')}" + (f"; note: {row['note']}" if row.get("note") else ""))

    print(f"Sources: {len(sources)} saved, {counted(len(load_quotes()['quotes']), 'quote')} recorded")
    print(f"Notes: {', '.join(relative(path) for path in notes)}" if notes else "Notes: none yet")

    if REPORT.exists():
        text = REPORT.read_text(encoding="utf-8")
        citations = sum(len(MARKER.findall(line)) for line in prose_lines(text))

        print(f"Report: {relative(REPORT)}, {len(text.split()):,} words, {counted(citations, 'citation')}")
    else:
        print("Report: not written yet")

    if exports:
        print(f"Exports: {', '.join(relative(path) for path in exports)}")
