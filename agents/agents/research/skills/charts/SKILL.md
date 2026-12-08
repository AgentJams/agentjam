---
name: charts
description: Drawing charts that show a finding honestly with res chart. Whether a chart is worth making, which kind fits the data, titles that state the finding, axes and baselines that don't mislead, source notes, putting the chart in the report, and a matplotlib starter for what res chart can't draw. Read before drawing a chart.
---

# Charts

A chart earns its place when the reader sees the finding faster than a sentence or a small table would tell it. Two numbers are a sentence. Six numbers are a table. A shape over time, a ranking or a relationship is a chart.

## Drawing one

`res chart` reads a CSV with a header row, draws in one house style, saves `charts/<name>.png`, and shows you the picture.

```bash
res chart data/acme.csv --x year --y revenue_usd_m --kind bar \
  --title "Acme's revenue grew 12% in fiscal 2025" \
  --ylabel "Revenue, USD millions" --note "Source: Acme annual reports, 2023 to 2025"
```

Put it in the report on its own line, with the finding as its caption, and cite the data in the sentence that discusses it:

```markdown
![Acme's revenue grew 12% in fiscal 2025](charts/acme.png)
```

## Which kind

| The data show | Kind | Notes |
| --- | --- | --- |
| A quantity over time | `line` | Dates as `2025-03-31` or `2025-03`, or years, in the `--x` column |
| A total over time, where the filled area means something | `area` | Only for quantities that add up |
| Amounts across a few named things | `bar` | Sort the CSV by value first, unless the names have a natural order |
| Amounts across many named things, or long names | `barh` | Up to a few dozen rows. Aggregate the rest into "Other" |
| How two measures relate | `scatter` | One point per row |

Several columns in `--y`, separated by commas, draw several series: `--y revenue_usd_m,costs_usd_m`. Keep to four or fewer. More than that is a table, or two charts.

## Honest charts

- **Bars start at zero.** A bar's length is the number. `res chart` does this for you. Don't work around it.
- **Lines may start above zero** when the change is the point. Say the scale in the axis label, and don't use the zoom to make a small change look large.
- **One axis.** Two series on two different scales can be made to show anything. Draw two charts, or index both to 100 at a common start.
- **Same units on one axis.** Dollars and percentages don't share one.
- **Show every period you have.** Don't start the chart at the year that flatters the finding, and don't join across a missing year as if it were measured.
- **Say what uncertainty is shown**, if any is: a range, a margin of error, a forecast. Mark forecasts as forecasts.
- **No decoration**: no 3D, no shadows, no pie charts with more than three slices.

## Words on the chart

- **The title states the finding**, not the topic: "Acme's revenue grew 12% in fiscal 2025", not "Acme revenue".
- **Axis labels name the measure and the unit**: "Revenue, USD millions".
- **`--note` names the source and the period**: "Source: Eurostat, 2015 to 2025". A chart is often copied out of its report, and should still say where its data came from.
- Every number on the chart must be a number the report can cite. Build the CSV from quoted figures, as in `data-analysis`.

## Look at it

`res chart` shows you the chart. Check, before it goes in the report:

1. Does the title's claim match what the picture shows?
2. Can every label be read, with none overlapping or cut off?
3. Are the series distinguishable without relying on colour alone? With more than three, label them in the CSV's column names clearly.
4. Is the newest or most important point where the eye lands?

Redraw until all four hold. `--name` saves a second version beside the first rather than over it.

## What res chart can't draw

Two panels, error bars, annotations on particular points, or a log scale need matplotlib. Copy `starters/chart.py`, change its data and drawing, and run it with `python <path>`. It uses the same style, saves under `charts/`, and prints a `view:` line so you are shown the result.

## Mistakes to avoid

- A chart of two numbers.
- A title that names the subject and leaves the reader to find the point.
- Sorting bars alphabetically when the ranking is the finding.
- Charting numbers that were never quoted from a source.
- A chart in the report that no sentence refers to.
