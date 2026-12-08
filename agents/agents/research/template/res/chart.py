"""Draws a chart from a CSV file with one house style, and shows it to the researcher."""

import csv
import re
from datetime import datetime

from common import CHARTS, fail, project_path, relative
from web import optional

KINDS = ("line", "bar", "barh", "scatter", "area")
PALETTE = ["#0072B2", "#D55E00", "#009E73", "#CC79A7", "#E69F00", "#56B4E9", "#000000"]
INK = "#1f2933"
MUTED = "#6b7280"
GRID = "#e5e7eb"
FIGURE_INCHES = (9, 5.4)
DPI = 160
MAX_LABELLED_BARS = 14
MAX_CATEGORIES = 60
MAX_LEVEL_LABEL_CHARS = 8


def number(text):
    """Reads a cell as a number, setting aside thousands separators, currency signs and a percent sign."""

    cleaned = re.sub(r"[,$€£%\s]", "", text or "")

    try:
        return float(cleaned)
    except ValueError:
        return None


def moment(text):
    """Reads a cell as a date, when it is written as an ISO date or a year and a month."""

    text = (text or "").strip()

    try:
        return datetime.fromisoformat(f"{text}-01" if re.fullmatch(r"\d{4}-\d{2}", text) else text) if "-" in text else None
    except ValueError:
        return None


def read_table(path):
    if not path.is_file():
        fail(f"There is no file at {relative(path)}")

    with open(path, newline="", encoding="utf-8-sig") as handle:
        rows = list(csv.DictReader(handle))

    if not rows:
        fail(f"{relative(path)} has no rows under its header")

    return rows


def column(rows, name, path):
    if name not in rows[0]:
        fail(f"{relative(path)} has no column named {name}. Its columns: {', '.join(rows[0].keys())}")

    return [row[name] for row in rows]


def horizontal(cells, kind):
    """Reads the column along the horizontal axis as dates, numbers or names, whichever all of its cells are."""

    dates = [moment(cell) for cell in cells]
    numbers = [number(cell) for cell in cells]

    if kind in ("line", "area", "scatter") and all(value is not None for value in dates):
        return dates

    if kind in ("line", "area", "scatter") and all(value is not None for value in numbers):
        return numbers

    if len(cells) > MAX_CATEGORIES:
        fail(f"{len(cells)} rows are too many names for one axis. Aggregate the data first, or chart a numeric column with --kind line")

    return cells


def style(axes, pyplot):
    for side in ("top", "right"):
        axes.spines[side].set_visible(False)

    for side in ("left", "bottom"):
        axes.spines[side].set_color(GRID)

    axes.tick_params(colors=MUTED, labelsize=10, length=0)
    axes.set_axisbelow(True)
    pyplot.rcParams["font.family"] = "DejaVu Sans"


def draw(axes, kind, across, series, ticker):
    """Draws each series on the axes in the kind of chart asked for."""

    width = 0.8 / len(series)

    for index, (name, values) in enumerate(series):
        colour = PALETTE[index % len(PALETTE)]
        offsets = [place + (index - (len(series) - 1) / 2) * width for place in range(len(across))]

        match kind:
            case "line":
                axes.plot(across, values, color=colour, linewidth=2.2, marker="o" if len(across) <= 30 else None, markersize=4, label=name)
            case "area":
                axes.fill_between(across, values, color=colour, alpha=0.25)
                axes.plot(across, values, color=colour, linewidth=2, label=name)
            case "scatter":
                axes.scatter(across, values, color=colour, s=28, alpha=0.85, label=name)
            case "bar":
                bars = axes.bar(offsets, values, width=width, color=colour, label=name)

                if len(across) * len(series) <= MAX_LABELLED_BARS:
                    axes.bar_label(bars, fmt="{:,.4g}", padding=3, fontsize=9, color=INK)
            case "barh":
                bars = axes.barh(offsets, values, height=width, color=colour, label=name)

                if len(across) * len(series) <= MAX_LABELLED_BARS:
                    axes.bar_label(bars, fmt="{:,.4g}", padding=3, fontsize=9, color=INK)

    if kind == "bar":
        slanted = max(len(str(label)) for label in across) > MAX_LEVEL_LABEL_CHARS

        axes.set_xticks(range(len(across)), across, rotation=30 if slanted else 0, ha="right" if slanted else "center")
        axes.grid(axis="y", color=GRID)
    elif kind == "barh":
        axes.set_yticks(range(len(across)), across)
        axes.invert_yaxis()
        axes.grid(axis="x", color=GRID)
    else:
        axes.grid(axis="y", color=GRID)

    # WARNING: matplotlib puts ticks between whole numbers, so years would read 2023.5 without this.
    if kind not in ("bar", "barh") and all(isinstance(value, float) and value.is_integer() for value in across):
        axes.xaxis.set_major_locator(ticker.MaxNLocator(integer=True))
        axes.xaxis.set_major_formatter(ticker.FormatStrFormatter("%d"))


def chart(data, options):
    """Draws a chart of one or more columns of a CSV file against another, and saves it under `charts/`.

    Postcondition: the chart is a PNG the researcher is shown, sized to sit in a report.
    Fails when a column is missing, or a value column holds a cell that isn't a number.
    """

    matplotlib = optional("matplotlib")

    if matplotlib is None:
        fail("Drawing a chart needs matplotlib, which isn't installed here")

    matplotlib.use("Agg")

    pyplot = optional("matplotlib.pyplot")
    path = project_path(data)
    rows = read_table(path)
    across = horizontal(column(rows, options.x, path), options.kind)
    names = [name.strip() for name in options.y.split(",") if name.strip()]
    series = []

    for name in names:
        values = [number(cell) for cell in column(rows, name, path)]

        if any(value is None for value in values):
            row = next(index for index, value in enumerate(values) if value is None) + 2
            fail(f"Column {name} of {relative(path)} isn't a number on line {row}. Clean the data first")

        series.append((name, values))

    figure, axes = pyplot.subplots(figsize=FIGURE_INCHES, dpi=DPI)

    style(axes, pyplot)
    draw(axes, options.kind, across, series, optional("matplotlib.ticker"))
    axes.set_xlabel(options.xlabel or ("" if options.kind == "barh" else options.x), color=MUTED, fontsize=10)
    axes.set_ylabel(options.ylabel or ("" if options.kind == "barh" or len(names) > 1 else names[0]), color=MUTED, fontsize=10)

    if options.title:
        axes.set_title(options.title, loc="left", fontsize=15, fontweight="bold", color=INK, pad=14)

    if len(series) > 1:
        axes.legend(frameon=False, fontsize=10)

    if options.note:
        figure.text(0.01, 0.01, options.note, fontsize=8.5, color=MUTED, ha="left", va="bottom")

    output = CHARTS / f"{re.sub(r'[^A-Za-z0-9_-]+', '-', options.name or path.stem).strip('-') or 'chart'}.png"

    output.parent.mkdir(parents=True, exist_ok=True)
    figure.tight_layout(rect=(0, 0.04 if options.note else 0, 1, 1))
    figure.savefig(output, facecolor="white")
    pyplot.close(figure)

    print(f"view: {relative(output)}")
    print(f"Charted {len(rows)} rows of {', '.join(names)} against {options.x}. Put it in the report as ![{options.title or path.stem}]({relative(output)}).")
