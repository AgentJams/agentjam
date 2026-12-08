"""obs fingerprint: normalises a stack trace to a hash that stays the same across releases.

The hash covers the error's type and the functions and files of its frames nearest the throw,
leaving out what changes between two occurrences of one bug: line numbers, the directories a
release is unpacked in, content hashes in file names, and the frames of libraries. A trace with
no frame gets a hash of its message with the ids and numbers taken out instead.
"""

import hashlib
import re
import sys
from pathlib import Path

from common import fail, print_json

# INVARIANT: how a trace with frames is hashed matches src/fingerprint/ line for line, where the
# factory computes the same hash to tell that two reports are one incident, and
# tests/fingerprint.test.ts runs both over the same traces. Change them together, with VERSION.
VERSION = "v1"
MAX_FRAMES = 8
LEAD_LINES = 1
TRAIL_LINES = 2

FRAME_PATTERNS = [
    ("python", re.compile(r'^File "(?P<file>[^"]+)", line [0-9]+(?:, in (?P<fn>.+))?$')),
    ("dotnet", re.compile(r"^at (?P<fn>[^()]+)\([^()]*\) in (?P<file>.+):line [0-9]+$")),
    ("call", re.compile(r"^at (?:async )?(?:new )?(?P<fn>[^()]+?) ?\((?P<file>[^()]*?)(?::[0-9]+){0,2}\)(?P<library> \[library\])?$")),
    ("bare", re.compile(r"^at (?:async )?(?P<file>[^ ()]+?)(?::[0-9]+){1,2}$")),
    ("ruby", re.compile(r"^(?:from )?(?P<file>[^ :]+\.rb):[0-9]+:in [`'](?P<fn>[^']+)'$")),
    ("php", re.compile(r"^#[0-9]+ (?P<file>[^()]+)\([0-9]+\): (?P<fn>[^()]+)")),
    ("go", re.compile(r"^(?P<file>[^ ]+\.go):[0-9]+(?: \+0x[0-9a-f]+)?$")),
]

LIBRARY_FILE = re.compile(r"(?:^|/)(?:node_modules|site-packages|dist-packages|vendor|gems)/|^node:|^internal/|^<frozen ")
LIBRARY_FUNCTION = re.compile(r"^(?:java|javax|jdk|sun|kotlin|kotlinx|scala|System|Microsoft)\.")
CONTENT_HASH = re.compile(r"[._-][0-9a-fA-F]{8,}(?=\.)")
ALIAS = re.compile(r" \[as [^\]]+\]$")
DIGITS = re.compile(r"[0-9]+")
TYPE_PREFIX = re.compile(r'^(?:Exception in thread "[^"]*" |Caused by: |Uncaught |Unhandled exception\. |Fatal error: )+')
TYPE_NAME = re.compile(r"^[A-Za-z_$][A-Za-z0-9_.$]*$")

MESSAGE_MASKS = [
    (re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"), "<uuid>"),
    (re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"), "<email>"),
    (re.compile(r"https?://[^ ]+"), "<url>"),
    (re.compile(r"\"[^\"]*\"|'[^']*'"), "<str>"),
    (re.compile(r"(?:0x)?[0-9a-fA-F]{8,}"), "<hex>"),
    (re.compile(r"[0-9]+"), "<n>"),
    (re.compile(r" +"), " "),
]


def file_name(path):
    name = path.replace("\\", "/").split("?")[0].split("/")[-1]

    return CONTENT_HASH.sub("", name)


def function_name(name):
    return DIGITS.sub("<n>", ALIAS.sub("", name.strip())) if name else "?"


def parse_frame(line):
    for kind, pattern in FRAME_PATTERNS:
        match = pattern.match(line)

        if not match:
            continue

        groups = match.groupdict()
        file = (groups.get("file") or "").replace("\\", "/")
        name = groups.get("fn") or ""

        return {
            "kind": kind,
            "frame": f"{function_name(name)} ({file_name(file)})",
            "library": bool(groups.get("library")) or bool(LIBRARY_FILE.search(file)) or bool(LIBRARY_FUNCTION.match(name)),
        }

    return None


def error_type(lines):
    for line in lines:
        head = TYPE_PREFIX.sub("", line).split(": ")[0].rstrip(":")

        if TYPE_NAME.match(head):
            return head

    return ""


def normalise_message(text):
    line = next((line.strip() for line in re.split(r"\r?\n", text) if line.strip()), "")

    for pattern, mask in MESSAGE_MASKS:
        line = pattern.sub(mask, line)

    return line.lower()


def digest(parts):
    return hashlib.sha256("\n".join(parts).encode("utf-8")).hexdigest()[:16]


def fingerprint(text):
    """Fingerprints a stack trace.

    Returns the hash, whether it covers the trace's frames ("stack") or only its message
    ("message"), the error's type, and the frames the hash covers, nearest the throw first.
    """

    lines = [line.strip() for line in re.split(r"\r?\n", text) if line.strip()]
    framed = [index for index, line in enumerate(lines) if parse_frame(line)]

    if not framed:
        return {"fingerprint": digest([VERSION, "message", normalise_message(text)]), "kind": "message", "type": "", "frames": []}

    # INVARIANT: a language puts the error's type on the line before its first frame or within two
    # lines of its last, so whatever else surrounds the trace, such as an email, is left out.
    trace = lines[max(framed[0] - LEAD_LINES, 0) : framed[-1] + TRAIL_LINES + 1]
    parsed = [(line, parse_frame(line)) for line in trace]
    frames = [frame for _, frame in parsed if frame]
    others = [line for line, frame in parsed if not frame]

    if frames[0]["kind"] == "python":
        frames.reverse()
        others.reverse()

    own = [frame for frame in frames if not frame["library"]] or frames
    kept = [frame["frame"] for frame in own[:MAX_FRAMES]]
    kind = error_type(others)

    return {"fingerprint": digest([VERSION, "stack", kind, *kept]), "kind": "stack", "type": kind, "frames": kept}


def run(args):
    if args.file in (None, "-"):
        text = sys.stdin.read()
    elif Path(args.file).exists():
        text = Path(args.file).read_text()
    else:
        fail(f"{args.file} doesn't exist; pass a file holding the stack trace, or pipe the trace in")

    if not text.strip():
        fail("there is no stack trace to fingerprint")

    result = fingerprint(text)

    if args.json:
        print_json(result)

        return

    print(f"fingerprint: {result['fingerprint']} ({result['kind']})")

    if result["kind"] == "message":
        print("No stack frame was recognised, so this is a hash of the first line with its ids and numbers taken out.")

        return

    print(f"type: {result['type'] or '(none)'}")
    print("frames:")

    for frame in result["frames"]:
        print(f"  {frame}")
