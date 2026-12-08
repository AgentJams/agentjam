"""The project's saved sources: what was read, kept word for word so every citation can be checked.

Each source is one markdown file, `sources/s<N>.md`, under a short header naming where it came
from, and `sources/index.json` lists them with a fingerprint of what was read, so a source edited
afterwards can't be cited. A source is saved once per address: reading the same
address again keeps its id, and replaces its text only while every quote taken from it still
stands. A search result, which is an excerpt, never replaces a source already saved.
"""

import hashlib
from urllib.parse import urlsplit

from common import PROJECT, QUOTES, SOURCE_INDEX, SOURCES, counted, fail, locked, now, read_json, relative, write_json, write_text
from text import body_start, find_span

VERSION = 1
MAX_SOURCE_CHARS = 400_000
MAX_TITLE_CHARS = 200
KINDS = ("page", "pdf", "document", "search", "browse")


def load_index():
    return read_json(SOURCE_INDEX, {"version": VERSION, "sources": []})


def load_quotes():
    return read_json(QUOTES, {"version": VERSION, "quotes": []})


def same_address(url):
    """Reduces an address to what names the page, so one page isn't saved twice under two spellings."""

    parts = urlsplit(url.strip())
    host = parts.netloc.lower().removeprefix("www.")

    return f"{host}{parts.path.rstrip('/')}?{parts.query}" if parts.netloc else url.strip()


def source_path(source):
    return PROJECT / source["file"]


def fingerprint(text):
    return hashlib.sha256(text.strip().encode("utf-8")).hexdigest()


def saved_text(source):
    text = source_path(source).read_text(encoding="utf-8")

    return text[body_start(text) :]


def source_problem(source):
    """Says why a saved source can't be cited, or None when its file is still what was read."""

    if not source_path(source).exists():
        return f"{source['id']} is in the index, but its file {source['file']} is gone"

    if fingerprint(saved_text(source)) != source.get("sha256"):
        return f"{source['file']} was changed after it was saved, so it no longer shows what was read"

    return None


def source_text(source):
    """Reads a saved source's own text, without the header above it, refusing a file that isn't what was read."""

    problem = source_problem(source)

    if problem:
        fail(f"{problem}. Save it again with `res fetch`, `res pdf` or `res read`")

    return saved_text(source)


def find_source(source_id):
    known = load_index()["sources"]
    found = next((source for source in known if source["id"] == source_id), None)

    if found is None:
        listed = ", ".join(source["id"] for source in known) or "none yet"
        fail(f"There is no source named {source_id}. Sources: {listed}. Save one with `res fetch <url>` or `res search`")

    return found


def header(source):
    lines = [f"{key}: {' '.join(str(source[key]).split())}" for key in ("id", "url", "title", "kind", "fetched", "published") if source.get(key)]

    return "---\n" + "\n".join(lines) + "\n---\n\n"


def broken_quotes(source_id, text):
    return [quote["id"] for quote in load_quotes()["quotes"] if quote["source"] == source_id and find_span(text, quote["text"]) is None]


def save_source(url, title, text, kind, published=None):
    """Saves what was read at an address as a source, or finds the source already saved for it.

    Precondition: `text` is the page's text as markdown.
    Postcondition: the source's file and the index agree, and no quote taken from the source is broken.

    Returns the source's index entry, and a note when an earlier save of the address was kept instead.
    """

    text = text.strip()

    if not text:
        fail(f"Nothing readable came back from {url}")

    clipped = len(text) > MAX_SOURCE_CHARS
    text = text[:MAX_SOURCE_CHARS]

    with locked():
        index = load_index()
        earlier = next((source for source in index["sources"] if same_address(source["url"]) == same_address(url)), None)
        note = f"Only its first {MAX_SOURCE_CHARS:,} characters were kept." if clipped else None

        intact = earlier is not None and source_problem(earlier) is None

        if intact and kind == "search":
            return earlier, f"Already saved as {earlier['id']}, which was kept: a search result is only an excerpt."

        if intact:
            broken = broken_quotes(earlier["id"], text)

            if broken:
                return earlier, f"Kept {earlier['id']} as it was saved, since {', '.join(broken)} quote text this read doesn't hold."

        number = 1 + max((int(source["id"][1:]) for source in index["sources"]), default=0)
        source_id = earlier["id"] if earlier else f"s{number}"
        source = {
            "id": source_id,
            "url": url,
            "title": " ".join((title or "").split())[:MAX_TITLE_CHARS] or url,
            "kind": kind,
            "file": relative(SOURCES / f"{source_id}.md"),
            "fetched": now(),
            "chars": len(text),
            "sha256": fingerprint(text),
            **({"published": published} if published else {}),
        }

        write_text(source_path(source), header(source) + text + "\n")
        index["sources"] = [source if known["id"] == source["id"] else known for known in index["sources"]] + ([] if earlier else [source])
        write_json(SOURCE_INDEX, index)

    return source, note


def source_line(source):
    published = f", published {source['published'][:10]}" if source.get("published") else ""

    return f"{source['id']}  {source['title']}\n    {source['url']} ({source['kind']}{published}, {source['chars']:,} characters) -> {source['file']}"


def report_saved(source, note):
    print(source_line(source))

    if note:
        print(f"    {note}")


def list_sources(find):
    """Prints every saved source, or only those whose title, address or text holds `find`."""

    sources = load_index()["sources"]
    wanted = (find or "").lower()
    shown = [
        source
        for source in sources
        if not wanted
        or wanted in f"{source['title']} {source['url']}".lower()
        or (source_problem(source) is None and wanted in saved_text(source).lower())
    ]

    if not sources:
        print("No sources are saved yet. Find some with `res search \"<query>\"`, or save one with `res fetch <url>`.")

        return

    for source in shown:
        print(source_line(source))

    print(f"{len(shown)} of {counted(len(sources), 'source')}." if wanted else f"{counted(len(sources), 'source')}.")
