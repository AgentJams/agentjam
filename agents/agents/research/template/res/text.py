"""Text matching and HTML reading that need only the standard library.

A quote counts as a span of a source when both read the same once the differences that don't
change what was said are set aside: letter case, runs of whitespace, curly or straight quotation
marks and dashes, and markdown's emphasis and link syntax. `find_span` gives the span back as
offsets into the source as it is saved, so anyone can open the file and read it there.
"""

import re
import unicodedata
from html.parser import HTMLParser
from urllib.parse import urljoin

TYPOGRAPHY = {
    "\u2018": "'",
    "\u2019": "'",
    "\u201a": "'",
    "\u201c": '"',
    "\u201d": '"',
    "\u201e": '"',
    "\u2010": "-",
    "\u2011": "-",
    "\u2012": "-",
    "\u2013": "-",
    "\u2014": "-",
    "\u2212": "-",
}
MARKUP = set("*_`~\\")
LINK = re.compile(r"!?\[([^\]\n]*)\]\((?:[^)\s]+)(?:\s+\"[^\"]*\")?\)")
HEADER = re.compile(r"\A---\n.*?\n---\n", re.DOTALL)

MIN_HINT_WORDS = 3
HINT_CONTEXT_CHARS = 120

SKIPPED_TAGS = {"script", "style", "noscript", "template", "svg", "head", "nav", "footer", "aside", "form", "iframe"}
BLOCK_TAGS = {
    "p", "div", "section", "article", "main", "header", "ul", "ol", "table", "blockquote", "pre", "figure",
    "figcaption", "dl", "dt", "dd", "hr", "details", "summary",
}
HEADINGS = {"h1": "#", "h2": "##", "h3": "###", "h4": "####", "h5": "#####", "h6": "######"}
VOID_TAGS = {"br", "hr", "img", "input", "meta", "link", "area", "base", "col", "embed", "source", "track", "wbr"}


def body_start(text):
    """Finds where a saved source's own text starts, after the header `res` wrote above it."""

    header = HEADER.match(text)

    return header.end() if header else 0


def link_syntax(text):
    """Marks the characters of markdown links that aren't the link's own words."""

    dropped = bytearray(len(text))

    for match in LINK.finditer(text):
        for index in range(match.start(), match.start(1)):
            dropped[index] = 1

        for index in range(match.end(1), match.end()):
            dropped[index] = 1

    return dropped


def normalized(text):
    """Reduces text to what was said, keeping for each character left where it sat in the original.

    Returns the reduced text and, for each of its characters, the offset in `text` it came from.
    """

    dropped = link_syntax(text)
    characters = []
    offsets = []

    for index, original in enumerate(text):
        if dropped[index]:
            continue

        for character in unicodedata.normalize("NFKC", original):
            character = TYPOGRAPHY.get(character, character).lower()

            if character in MARKUP:
                continue

            if character.isspace():
                if not characters or characters[-1] == " ":
                    continue

                character = " "

            characters.append(character)
            offsets.append(index)

    while characters and characters[-1] == " ":
        characters.pop()
        offsets.pop()

    return "".join(characters), offsets


def find_span(source, quote):
    """Finds a quote in a source.

    Returns None when the source doesn't hold it, and otherwise where the span starts and ends in the
    source, with the span as the source words it: its own letter case and marks, on one line.
    """

    reduced, offsets = normalized(source)
    wanted, _ = normalized(quote)
    at = reduced.find(wanted) if wanted else -1

    if at < 0:
        return None

    places = list(dict.fromkeys(offsets[at : at + len(wanted)]))
    shown = "".join(" " if source[place].isspace() else source[place] for place in places)

    return {"start": places[0], "end": places[-1] + 1, "shown": shown}


def closest_passage(source, quote):
    """Finds the passage of a source nearest to a quote it doesn't hold, for the researcher to copy from.

    The nearest passage is where the longest run of the quote's words is, with the text around it.
    Returns None when no run of `MIN_HINT_WORDS` words of the quote is in the source.
    """

    reduced, offsets = normalized(source)
    words = normalized(quote)[0].split(" ")

    for length in range(len(words) - 1, MIN_HINT_WORDS - 1, -1):
        for first in range(len(words) - length + 1):
            run = " ".join(words[first : first + length])
            at = reduced.find(run)

            if at >= 0:
                start = offsets[max(0, at - HINT_CONTEXT_CHARS)]
                end = offsets[min(len(offsets) - 1, at + len(run) + HINT_CONTEXT_CHARS)] + 1

                return plain(source[start:end])

    return None


def plain(text):
    """Lays text out on one line as a reader would see it: no link syntax, no emphasis marks, single spaces."""

    words = LINK.sub(lambda match: match.group(1), text)

    return " ".join("".join(character for character in words if character not in MARKUP).split())


class PageReader(HTMLParser):
    """Reads a page's text as markdown without any package: headings, paragraphs, lists, links and table rows."""

    def __init__(self, base_url):
        super().__init__(convert_charrefs=True)
        self.base_url = base_url
        self.parts = []
        self.title = ""
        self.skipping = []
        self.in_title = False
        self.links = []
        self.rows = 0
        self.cells = 0
        self.preformatted = 0

    def target(self, address):
        """Resolves a link's address against the page's, or returns None for a link that leads nowhere on the web."""

        resolved = urljoin(self.base_url, address) if address and not address.startswith("#") else ""

        return resolved if resolved.startswith(("http://", "https://")) else None

    def handle_starttag(self, tag, attributes):
        if tag == "title":
            self.in_title = True

        if tag in SKIPPED_TAGS and tag not in VOID_TAGS:
            self.skipping.append(tag)

        if self.skipping:
            return

        self.preformatted += tag == "pre"

        if tag in HEADINGS:
            self.parts.append(f"\n\n{HEADINGS[tag]} ")
        elif tag == "li":
            self.parts.append("\n- ")
        elif tag == "br":
            self.parts.append("\n")
        elif tag == "table":
            self.rows = 0
            self.parts.append("\n\n")
        elif tag == "tr":
            self.cells = 0
            self.parts.append("\n|")
        elif tag in ("td", "th"):
            self.cells += 1
            self.parts.append(" ")
        elif tag == "a":
            target = self.target(dict(attributes).get("href") or "")

            self.links.append(target)
            self.parts.append("[" if target else "")
        elif tag in BLOCK_TAGS:
            self.parts.append("\n\n")

    def handle_endtag(self, tag):
        if tag == "title":
            self.in_title = False

        if self.skipping:
            if tag == self.skipping[-1]:
                self.skipping.pop()

            return

        self.preformatted -= tag == "pre" and self.preformatted > 0

        if tag == "a" and self.links:
            target = self.links.pop()

            self.parts.append(f"]({target})" if target else "")
        elif tag in ("td", "th"):
            self.parts.append(" |")
        elif tag == "tr":
            self.rows += 1
            self.parts.append("\n|" + " --- |" * self.cells if self.rows == 1 else "")
        elif tag in HEADINGS or tag in BLOCK_TAGS:
            self.parts.append("\n\n")

    def handle_data(self, data):
        if self.in_title:
            self.title += data

        # WARNING: a line break in a page's markup is only a space to a reader, except inside <pre>, so
        # the only line breaks kept are the ones the tags above stand for.
        if not self.skipping:
            self.parts.append(data if self.preformatted else re.sub(r"\s+", " ", data))

    def markdown(self):
        text = re.sub(r"\[\s*\]\([^)]*\)", "", "".join(self.parts))
        lines = [" ".join(line.split()) for line in text.split("\n")]

        return re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip()


def read_page(html, base_url):
    """Reads a page's title and its text as markdown, with the standard library alone."""

    reader = PageReader(base_url)

    reader.feed(html)
    reader.close()

    return " ".join(reader.title.split()), reader.markdown()
