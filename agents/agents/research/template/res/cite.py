"""Quotes and citations: what makes a report's claims checkable against what was actually read.

`quote` records a span of a saved source and refuses text the source doesn't hold. A report cites
a recorded quote as `[^q7]`, right after the claim it supports. `check` holds a report to that:
every citation is a recorded quote whose source still holds the span, and every address in the
report is a saved source. `render` writes the report out with each quote as a footnote and the
sources it draws on listed below. Everything here runs on the standard library, since the finish
gate depends on it.
"""

import re
import sys

from common import OUT, PROJECT, QUOTES, counted, fail, locked, now, relative, write_json, write_text
from sources import find_source, load_index, load_quotes, same_address, saved_text, source_problem, source_text
from text import closest_passage, find_span, normalized

MARKER = re.compile(r"\[\^([^\]\s]+)\](?!:)")
DEFINITION = re.compile(r"^\s{0,3}\[\^([^\]\s]+)\]:")
ADDRESS = re.compile(r"https?://[^\s<>\"'`\]]+")
FENCE = re.compile(r"^\s{0,3}(```|~~~)")
QUOTE_ID = re.compile(r"^q\d+$")
STAMP = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z")

MIN_QUOTE_CHARS = 15
MAX_QUOTE_CHARS = 600
MAX_SHOWN_PROBLEMS = 40
CHECK_FILE = OUT / "cite-check.json"
RENDERED_REPORT = OUT / "report.md"
UNVERIFIED = "[citation not verified]"


def record_quote(source_id, wording):
    """Records a span of a saved source as a quote a report can cite, and prints the quote's id.

    Postcondition: the quote is in `sources/quotes.json`, once, however often it is recorded.
    Fails when the source doesn't hold the wording, naming the nearest passage it does hold.
    """

    source = find_source(source_id)
    text = source_text(source)
    length = len(normalized(wording)[0])

    if length < MIN_QUOTE_CHARS:
        fail(f"That quote is too short to be checked. Quote at least {MIN_QUOTE_CHARS} characters, enough to carry the claim")

    if length > MAX_QUOTE_CHARS:
        fail(f"That quote runs {length} characters. Quote the sentence that carries the claim, at most {MAX_QUOTE_CHARS} characters")

    span = find_span(text, wording)

    if span is None:
        nearest = closest_passage(text, wording)
        hint = f' The nearest passage reads: "{nearest}"' if nearest else f" Read it with `view {source['file']}`."

        fail(f"{source_id} doesn't hold that text. Quote its words exactly as they are saved.{hint}")

    with locked():
        quotes = load_quotes()
        wanted = normalized(span["shown"])[0]
        known = next((quote for quote in quotes["quotes"] if quote["source"] == source_id and normalized(quote["text"])[0] == wanted), None)
        number = 1 + max((int(quote["id"][1:]) for quote in quotes["quotes"]), default=0)
        quote = known or {"id": f"q{number}", "source": source_id, "text": span["shown"], "recorded": now()}

        if known is None:
            write_json(QUOTES, {**quotes, "quotes": [*quotes["quotes"], quote]})

    print(f'{quote["id"]}  {source_id}  "{quote["text"]}"')
    print(f"Cite it as [^{quote['id']}], right after the claim it supports.")


def list_quotes(source_id):
    """Prints every recorded quote, or only those taken from one source."""

    quotes = [quote for quote in load_quotes()["quotes"] if source_id in (None, quote["source"])]

    for quote in quotes:
        print(f'{quote["id"]}  {quote["source"]}  "{quote["text"]}"')

    print(f"{counted(len(quotes), 'quote')}." if quotes else "No quotes are recorded yet. Record one with `res quote <source> \"<text>\"`.")


def prose_lines(text):
    """Lists a document's lines with fenced code blanked out, so line numbers still match the file."""

    lines = []
    fenced = False

    for line in text.split("\n"):
        if FENCE.match(line):
            fenced = not fenced
            lines.append("")
        else:
            lines.append("" if fenced else line)

    return lines


def address_of(match):
    return match.rstrip(".,;:!?)*_")


def quote_problem(quote, sources):
    """Says what is wrong with a recorded quote, or None when its source still holds it."""

    source = sources.get(quote["source"])

    if source is None:
        return f"its source {quote['source']} isn't in the index"

    if source_problem(source):
        return source_problem(source)

    if find_span(saved_text(source), quote["text"]) is None:
        return f"{source['id']} no longer holds the quoted text"

    return None


def examine(path):
    """Checks every citation and address in a document against the saved sources and recorded quotes.

    Returns the problems found, each naming its line, and the ids of the quotes cited, in order.
    """

    quotes = {quote["id"]: quote for quote in load_quotes()["quotes"]}
    sources = {source["id"]: source for source in load_index()["sources"]}
    addresses = {same_address(source["url"]) for source in sources.values()}
    problems = []
    cited = []

    for number, line in enumerate(prose_lines(path.read_text(encoding="utf-8")), start=1):
        if DEFINITION.match(line):
            problems.append(f"line {number}: a footnote is written out by hand. Take it out: `res` writes every footnote from the recorded quotes")

            continue

        for label in MARKER.findall(line):
            if label in quotes:
                cited.append(label)
            else:
                problems.append(f'line {number}: [^{label}] isn\'t a recorded quote. Record one with `res quote <source> "<text>"` and cite the id it prints')

        for match in ADDRESS.findall(line):
            if same_address(address_of(match)) not in addresses:
                problems.append(f"line {number}: {address_of(match)} isn't a saved source. Save it with `res fetch`, or take the address out")

    for label in dict.fromkeys(cited):
        problem = quote_problem(quotes[label], sources)

        if problem:
            problems.append(f"[^{label}]: {problem}. Save the source again with `res fetch`, then record the quote from what is saved")

    return problems, cited


def check(path, allow_none, since=None):
    """Holds a document to its sources, exiting with 1 unless every citation and address in it stands.

    With `since`, a document that cites anything must cite a quote recorded at or after that time,
    so a digest can't pass on what an earlier brief already rested on.

    Postcondition: `out/cite-check.json` records what was found.
    """

    if since and not STAMP.fullmatch(since):
        fail(f"--since takes a time as `res` writes it, such as 2026-03-01T09:00:00Z, and {since} isn't one")

    if not path.exists():
        fail(f"{relative(path)} doesn't exist yet")

    problems, cited = examine(path)
    quotes = {quote["id"]: quote for quote in load_quotes()["quotes"]}
    sources = sorted({quotes[label]["source"] for label in cited})

    if not cited and not allow_none:
        problems.append('Nothing is cited. Every claim needs a recorded quote behind it: `res quote <source> "<text>"`, then [^qN] after the claim')

    if since and cited and not any(quotes[label]["recorded"] >= since for label in cited):
        problems.append(
            f"Every citation is of a quote recorded before {since}, so nothing cited here was found since. "
            "Cite what this run found, or cite nothing and say that nothing changed"
        )

    write_json(
        CHECK_FILE,
        {
            "file": relative(path),
            "checked": now(),
            "ok": not problems,
            "citations": len(cited),
            "quotes": len(set(cited)),
            "sources": sources,
            "problems": problems,
        },
    )

    if problems:
        print(f"{counted(len(problems), 'citation problem')} in {relative(path)}:")
        print("\n".join(f"- {problem}" for problem in problems[:MAX_SHOWN_PROBLEMS]))

        if len(problems) > MAX_SHOWN_PROBLEMS:
            print(f"...and {len(problems) - MAX_SHOWN_PROBLEMS} more.")

        sys.exit(1)

    print(
        f"Citations hold in {relative(path)}: {counted(len(cited), 'citation')} of {counted(len(set(cited)), 'quote')} "
        f"from {counted(len(sources), 'source')}."
    )


def link(source):
    title = source["title"].replace("[", "(").replace("]", ")")

    return f"[{title}]({source['url']})"


def source_entry(source):
    published = f", published {source['published'][:10]}" if source.get("published") else ""

    return f"- {link(source)}{published}, read {source['fetched'][:10]}"


def rendered(text):
    """Writes a document out for a reader: each standing citation becomes a footnote quoting its source.

    A citation that doesn't stand is replaced with a plain note, so a reader never takes it for a checked one.
    Returns the document, and how many citations it holds that don't stand.
    """

    quotes = {quote["id"]: quote for quote in load_quotes()["quotes"]}
    sources = {source["id"]: source for source in load_index()["sources"]}
    standing = {label: quote for label, quote in quotes.items() if quote_problem(quote, sources) is None}
    cited = []
    unverified = 0
    lines = []

    def footnote(match):
        nonlocal unverified
        label = match.group(1)

        if label in standing:
            cited.append(label)

            return match.group(0)

        unverified += 1

        return f" {UNVERIFIED}"

    for original, line in zip(text.split("\n"), prose_lines(text)):
        if not DEFINITION.match(line):
            lines.append(MARKER.sub(footnote, original) if line else original)

    labels = list(dict.fromkeys(cited))
    used = list(dict.fromkeys(standing[label]["source"] for label in labels))
    notes = [f"[^{label}]: \u201c{standing[label]['text']}\u201d ({link(sources[standing[label]['source']])})" for label in labels]
    listing = ["## Sources", "", *[source_entry(sources[source_id]) for source_id in used]] if used else []
    body = "\n".join(lines).rstrip()

    return "\n\n".join(part for part in (body, "\n".join(listing), "\n\n".join(notes)) if part) + "\n", unverified


def render(path, output):
    """Writes a document with its citations as footnotes, to a file or, when `output` is "-", to the terminal."""

    if not path.exists():
        fail(f"{relative(path)} doesn't exist yet")

    document, unverified = rendered(path.read_text(encoding="utf-8"))

    if output == "-":
        sys.stdout.write(document)

        return

    target = (PROJECT / output) if output else RENDERED_REPORT

    write_text(target, document)
    print(f"Wrote {relative(target)}" + (f", marking {counted(unverified, 'citation')} that didn't stand as unverified." if unverified else "."))
