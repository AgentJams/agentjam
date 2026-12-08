"""A chart script for what `res chart` can't draw: copy it, change DATA, NAME, the words and `draw`, and run it with `python <path>`.

It draws in the same style as `res chart`, saves the chart under `charts/`, and prints a `view:`
line, which is how you are shown the picture.
"""

import csv
from pathlib import Path

from matplotlib import pyplot

DATA = Path("data/acme.csv")
NAME = "acme-annotated"
TITLE = "Acme's revenue grew 12% in fiscal 2025"
Y_LABEL = "Revenue, USD millions"
NOTE = "Source: Acme annual reports, 2023 to 2025"
X_COLUMN = "year"
Y_COLUMN = "revenue_usd_m"

PALETTE = ["#0072B2", "#D55E00", "#009E73", "#CC79A7", "#E69F00", "#56B4E9", "#000000"]
INK = "#1f2933"
MUTED = "#6b7280"
GRID = "#e5e7eb"


def read_rows(path):
    with open(path, newline="", encoding="utf-8-sig") as handle:
        return list(csv.DictReader(handle))


def style(axes):
    for side in ("top", "right"):
        axes.spines[side].set_visible(False)

    for side in ("left", "bottom"):
        axes.spines[side].set_color(GRID)

    axes.tick_params(colors=MUTED, labelsize=10, length=0)
    axes.grid(axis="y", color=GRID, linewidth=0.8)
    axes.set_axisbelow(True)


def draw(axes, rows):
    labels = [row[X_COLUMN] for row in rows]
    values = [float(row[Y_COLUMN].replace(",", "")) for row in rows]

    axes.bar(labels, values, color=PALETTE[0], width=0.6)
    axes.set_ylim(bottom=0)
    axes.annotate(
        f"{values[-1]:,.0f}",
        xy=(len(values) - 1, values[-1]),
        xytext=(0, 6),
        textcoords="offset points",
        ha="center",
        color=INK,
        fontsize=11,
        fontweight="bold",
    )


def main():
    pyplot.switch_backend("Agg")
    pyplot.rcParams["font.family"] = "DejaVu Sans"

    rows = read_rows(DATA)
    figure, axes = pyplot.subplots(figsize=(9, 5.4), layout="constrained")
    output = Path("charts") / f"{NAME}.png"

    style(axes)
    draw(axes, rows)
    axes.set_title(TITLE, loc="left", color=INK, fontsize=14, fontweight="bold", pad=14)
    axes.set_ylabel(Y_LABEL, color=MUTED, fontsize=10)
    figure.supxlabel(NOTE, x=0.01, ha="left", color=MUTED, fontsize=9)

    output.parent.mkdir(parents=True, exist_ok=True)
    figure.savefig(output, dpi=160, facecolor="white")
    print(f"view: {output}")


if __name__ == "__main__":
    main()
