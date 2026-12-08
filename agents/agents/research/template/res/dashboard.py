"""Makes a dashboard: one HTML page of headline figures, charts and tables, which opens anywhere.

The page is written from `dashboard.json`, which says what to show, and the CSV files it names. It
holds no script and loads nothing, so it can be mailed or opened from a disk. Every headline figure
is tied to a recorded quote or to the table it was computed from, and the quotes are listed at the
foot of the page with their sources.
"""

import csv
import html
import math
from datetime import datetime, timezone
from pathlib import Path

from chart import number
from common import OUT, PROJECT, counted, fail, project_path, read_json, relative, size_note, write_text
from sources import load_index, load_quotes

SPEC = PROJECT / "dashboard.json"
STYLESHEET = Path(__file__).parent / "assets" / "dashboard.css"
CHART_KINDS = ("bar", "line")
MAX_FIGURES = 8
MAX_CHARTS = 6
MAX_TABLES = 6
MAX_SERIES = 6
MAX_POINTS = 60
MAX_TABLE_ROWS = 200
MAX_LABELS = 12
MAX_LABEL_CHARS = 14
WIDTH = 720
HEIGHT = 320
LEFT = 64
RIGHT = 16
TOP = 16
BOTTOM = 44
TICKS = 4
BAR_SHARE = 0.72
COLOURS = ("#2f6fed", "#e8590c", "#2b8a3e", "#9c36b5", "#c92a2a", "#0b7285")
NUMERIC = ' class="num"'

EXAMPLE = """{
  "title": "Heat pump sales in 2025",
  "summary": "One short paragraph that gives the answer.",
  "figures": [{"label": "Units sold", "value": "1.9 million", "note": "up 12% on 2024", "quote": "q3"}],
  "charts": [{"title": "Sales by year", "kind": "bar", "data": "data/sales.csv", "x": "year", "y": ["heat_pumps"]}],
  "tables": [{"title": "By region", "data": "data/regions.csv"}]
}"""


def text(value):
    return html.escape(str(value), quote=True)


def listed(spec, name, limit):
    """Reads one of a spec's lists, which may be left out, and holds it to what a page can carry."""

    items = spec.get(name, [])

    if not isinstance(items, list) or not all(isinstance(item, dict) for item in items):
        fail(f'"{name}" in the dashboard\'s spec must be a list of objects')

    if len(items) > limit:
        fail(f"A dashboard shows at most {limit} {name}, and the spec has {len(items)}. Keep those that carry the answer")

    return items


def wanted(item, name, where):
    """Reads a field a spec must give as non-empty text."""

    value = item.get(name)

    if not isinstance(value, str) or not value.strip():
        fail(f'{where} needs "{name}"')

    return value.strip()


def table(path, where):
    """Reads a CSV file as its header and rows, failing on one a page can't show."""

    file = project_path(path)

    if not file.is_file():
        fail(f"{where} names {path}, which doesn't exist")

    with open(file, newline="", encoding="utf-8-sig") as handle:
        rows = [row for row in csv.reader(handle) if row]

    if len(rows) < 2:
        fail(f"{where} names {path}, which holds no row of data under its header")

    return rows[0], rows[1:]


def figure(item, quotes, cited):
    """Writes one headline figure, tied to the quote or the table it rests on."""

    where = f'The figure "{item.get("label", "")}"'
    label, value = wanted(item, "label", "A figure"), wanted(item, "value", where)
    quote, source = item.get("quote"), item.get("from")

    if quote is None and source is None:
        fail(f'{where} rests on nothing. Give "quote" with a recorded quote\'s id, or "from" with the table it was computed from')

    if quote is not None and quote not in quotes:
        fail(f"{where} cites {quote}, which isn't a recorded quote. `res quotes` lists them")

    if source is not None:
        table(source, where)

    if quote is not None and quote not in cited:
        cited.append(quote)

    mark = f'<sup><a href="#{text(quote)}">{cited.index(quote) + 1}</a></sup>' if quote is not None else ""
    basis = "" if source is None else f'<p class="basis">Computed from {text(source)}</p>'
    note = f'<p class="note">{text(item["note"])}</p>' if item.get("note") else ""

    return f'<div class="figure"><p class="label">{text(label)}</p><p class="value">{text(value)}{mark}</p>{note}{basis}</div>'


def ticks(low, high):
    """Picks round values for a chart's horizontal lines, from the lowest value shown to the highest."""

    step = 10 ** math.floor(math.log10((high - low) / TICKS))
    step = next(step * factor for factor in (1, 2, 5, 10) if (high - low) / (step * factor) <= TICKS)
    first = math.floor(low / step) * step

    return [first + step * index for index in range(math.ceil((high - first) / step) + 1)]


def compact(value):
    """Writes an axis value briefly: 1.2M, 340k, 0.25."""

    for limit, suffix in ((1e9, "B"), (1e6, "M"), (1e3, "k")):
        if abs(value) >= limit:
            return f"{value / limit:g}{suffix}"

    return f"{value:g}"


def series_of(item, where):
    """Reads a chart's labels and its series of numbers from the columns its spec names."""

    header, rows = table(wanted(item, "data", where), where)
    x, names = wanted(item, "x", where), item.get("y")

    if not isinstance(names, list) or not names or len(names) > MAX_SERIES:
        fail(f'{where} needs "y", a list of one to {MAX_SERIES} columns to draw')

    missing = [name for name in [x, *names] if name not in header]

    if missing:
        fail(f"{where} names {', '.join(map(str, missing))}, and its table's columns are {', '.join(header)}")

    if len(rows) > MAX_POINTS:
        fail(f"{where} would draw {len(rows)} points, and a chart shows at most {MAX_POINTS}. Group the table first")

    labels = [row[header.index(x)] for row in rows]
    series = [[number(row[header.index(name)]) for row in rows] for name in names]
    blank = [name for name, values in zip(names, series) if any(value is None for value in values)]

    if blank:
        fail(f"{where} can't draw {', '.join(blank)}, which holds a cell that isn't a number")

    return labels, names, series


def chart(item):
    """Draws one chart as inline SVG: bars side by side or lines, over a labelled axis, with a legend."""

    where = f'The chart "{item.get("title", "")}"'
    title, kind = wanted(item, "title", "A chart"), item.get("kind", "bar")

    if kind not in CHART_KINDS:
        fail(f'{where} has "kind": "{kind}". A dashboard draws {" and ".join(CHART_KINDS)} charts')

    labels, names, series = series_of(item, where)
    values = [value for column in series for value in column]
    marks = ticks(min(0, *values), max(0, *values) or 1)
    low, high = marks[0], marks[-1]
    plot_width, plot_height = WIDTH - LEFT - RIGHT, HEIGHT - TOP - BOTTOM
    slot = plot_width / len(labels)

    def y_of(value):
        return TOP + plot_height * (high - value) / (high - low)

    def x_of(index):
        return LEFT + slot * (index + 0.5)

    parts = [f'<svg viewBox="0 0 {WIDTH} {HEIGHT}" role="img" aria-label="{text(title)}">']

    for mark in marks:
        parts.append(f'<line class="grid" x1="{LEFT}" x2="{WIDTH - RIGHT}" y1="{y_of(mark):.1f}" y2="{y_of(mark):.1f}"/>')
        parts.append(f'<text class="tick" x="{LEFT - 8}" y="{y_of(mark) + 4:.1f}" text-anchor="end">{text(compact(mark))}</text>')

    every = math.ceil(len(labels) / MAX_LABELS)

    for index, label in enumerate(labels):
        if index % every == 0:
            short = label if len(label) <= MAX_LABEL_CHARS else f"{label[: MAX_LABEL_CHARS - 1]}…"

            parts.append(f'<text class="tick" x="{x_of(index):.1f}" y="{HEIGHT - BOTTOM + 18}" text-anchor="middle">{text(short)}</text>')

    for number_of, (name, column) in enumerate(zip(names, series)):
        colour = COLOURS[number_of % len(COLOURS)]

        if kind == "line":
            points = " ".join(f"{x_of(index):.1f},{y_of(value):.1f}" for index, value in enumerate(column))

            parts.append(f'<polyline fill="none" stroke="{colour}" stroke-width="2.5" points="{points}"/>')

        for index, value in enumerate(column):
            tip = f"<title>{text(name)}, {text(labels[index])}: {text(f'{value:g}')}</title>"

            if kind == "line":
                parts.append(f'<circle cx="{x_of(index):.1f}" cy="{y_of(value):.1f}" r="3.5" fill="{colour}">{tip}</circle>')

                continue

            width = slot * BAR_SHARE / len(names)
            left = x_of(index) - slot * BAR_SHARE / 2 + width * number_of
            top, bottom = sorted((y_of(value), y_of(0)))

            parts.append(f'<rect x="{left:.1f}" y="{top:.1f}" width="{width:.1f}" height="{max(1, bottom - top):.1f}" fill="{colour}">{tip}</rect>')

    parts.append(f'<line class="axis" x1="{LEFT}" x2="{WIDTH - RIGHT}" y1="{y_of(0):.1f}" y2="{y_of(0):.1f}"/></svg>')

    legend = "".join(
        f'<span><i style="background:{COLOURS[index % len(COLOURS)]}"></i>{text(name)}</span>' for index, name in enumerate(names)
    )
    unit = f' <span class="unit">{text(item["unit"])}</span>' if item.get("unit") else ""

    return f'<section class="chart"><h2>{text(title)}{unit}</h2>{"".join(parts)}<p class="legend">{legend}</p></section>'


def grid(item):
    """Writes a CSV file out as a table, numbers to the right, and says so when it is cut short."""

    where = f'The table "{item.get("title", "")}"'
    title = wanted(item, "title", "A table")
    header, rows = table(wanted(item, "data", where), where)
    shown = rows[:MAX_TABLE_ROWS]
    head = "".join(f"<th{NUMERIC if number(first) is not None else ''}>{text(cell)}</th>" for cell, first in zip(header, rows[0]))

    body = "".join(
        "<tr>" + "".join(f"<td{NUMERIC if number(cell) is not None else ''}>{text(cell)}</td>" for cell in row) + "</tr>" for row in shown
    )

    cut = f'<p class="note">The first {len(shown)} of {len(rows)} rows.</p>' if len(rows) > len(shown) else ""

    return f'<section class="table"><h2>{text(title)}</h2><div class="scroll"><table><thead><tr>{head}</tr></thead><tbody>{body}</tbody></table></div>{cut}</section>'


def footnotes(cited, quotes):
    """Lists the quotes the figures cite, each with the source it was read from."""

    if not cited:
        return ""

    sources = {source["id"]: source for source in load_index()["sources"]}
    items = []

    for quote_id in cited:
        quote = quotes[quote_id]
        source = sources.get(quote["source"], {})
        address = source.get("url", "")
        title = text(source.get("title") or address or quote["source"])
        link = f'<a href="{text(address)}">{title}</a>' if address.startswith(("http://", "https://")) else title

        items.append(f'<li id="{text(quote_id)}">“{text(quote["text"])}” {link}</li>')

    return f'<section class="sources"><h2>Sources</h2><ol>{"".join(items)}</ol></section>'


def dashboard(given, name):
    """Writes the dashboard a spec describes to `out/`, as one HTML page.

    Fails, saying what to change, on a spec that can't be read, a figure that rests on nothing, a
    quote that was never recorded, and a table or a column that doesn't exist.
    """

    path = project_path(given[0]) if given else SPEC

    if not path.is_file():
        fail(f"A dashboard is made from {relative(path)}, which doesn't exist yet. Write it like this:\n{EXAMPLE}")

    try:
        spec = read_json(path)
    except ValueError as error:
        fail(f"{relative(path)} isn't JSON: {error}")

    if not isinstance(spec, dict):
        fail(f"{relative(path)} must hold one JSON object, like this:\n{EXAMPLE}")

    title = wanted(spec, "title", "The dashboard")
    quotes = {quote["id"]: quote for quote in load_quotes()["quotes"]}
    cited = []
    figures = [figure(item, quotes, cited) for item in listed(spec, "figures", MAX_FIGURES)]
    charts = [chart(item) for item in listed(spec, "charts", MAX_CHARTS)]
    tables = [grid(item) for item in listed(spec, "tables", MAX_TABLES)]

    if not figures and not charts and not tables:
        fail("The dashboard's spec shows nothing. Give it figures, charts or tables")

    summary = f'<p class="summary">{text(spec["summary"])}</p>' if isinstance(spec.get("summary"), str) and spec["summary"].strip() else ""
    today = datetime.now(timezone.utc)
    tiles = f'<div class="figures">{"".join(figures)}</div>' if figures else ""
    output = OUT / f"{name or 'dashboard'}.html"

    write_text(
        output,
        "<!doctype html>\n"
        f'<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
        f"<title>{text(title)}</title><style>{STYLESHEET.read_text(encoding='utf-8')}</style></head><body><main>"
        f"<header><h1>{text(title)}</h1>{summary}</header>"
        f'{tiles}{"".join(charts)}{"".join(tables)}'
        f"{footnotes(cited, quotes)}<footer>Made on {today.day} {today.strftime('%B %Y')}.</footer></main></body></html>\n",
    )

    print(
        f"Wrote {relative(output)}, {size_note(output)}: {counted(len(figures), 'figure')}, {counted(len(charts), 'chart')} "
        f"and {counted(len(tables), 'table')}, citing {counted(len(cited), 'quote')}."
    )
