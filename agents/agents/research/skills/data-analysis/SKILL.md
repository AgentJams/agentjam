---
name: data-analysis
description: Turning figures from sources into tables and computed results the report can state. Building a tidy CSV, checking units and definitions before comparing, computing with pandas or DuckDB in a script that is kept, citing computed figures, and what not to conclude. Read before computing anything from sourced numbers.
---

# Data analysis

A computed figure is only as good as its inputs and its arithmetic, and the reader can check neither unless you show both. Keep every input tied to a quote, keep the script, and say in the report that the figure is computed.

## From sources to a table

1. **Record a quote for every figure you will use**, as in `citation-and-quoting`. A table row is quoted as it is saved.
2. **Write a tidy CSV**: one row per observation, one column per variable, a header row, plain numbers.

```csv
year,revenue_usd_m,headcount,quote
2024,3762,4100,q8
2025,4213,3936,q7
```

3. **Name the unit in the column** (`revenue_usd_m`, `share_pct`), never in the cells.
4. **Keep a `quote` column** with the quote id each row came from, so every number traces back.
5. Save tables the report uses under `data/`. A researcher saves its own under `notes/<id>/`.

For a table that is already a file (a CSV or XLSX the requester attached, or a download), `res read <file>` saves it as a source so it can be quoted, and pandas reads it directly.

## Before comparing two numbers

Check that they measure the same thing. Most wrong findings in a research report are a mismatch here, not bad arithmetic.

| Check | Typical trap |
| --- | --- |
| Period | Fiscal year against calendar year. A quarter against a year. Year-end against average |
| Unit and scale | Thousands against millions. Percent against percentage points |
| Currency and prices | Dollars against euros. Nominal against inflation-adjusted |
| Definition | Revenue against net revenue. Employees against full-time equivalents. "Adjusted" figures |
| Scope | Group against one subsidiary. One country against worldwide |
| Vintage | A first estimate against a later revision of the same figure |
| Denominator | Per person, per household, per employee, per unit sold |

When two figures don't match on one of these, either convert with a sourced rate and say so, or don't compare them.

## Computing

Copy `starters/analysis.py` beside your data, change its three parts (load, check, compute), and run it with `python <path>`. It stops on missing values, duplicate keys and unsorted periods, prints the result, and writes a CSV that `res chart` and `res export --to xlsx` read.

For a question across several tables, DuckDB reads CSV files in place:

```bash
python -c "import duckdb; print(duckdb.sql(\"select region, sum(revenue_usd_m) as revenue from 'data/sales.csv' group by region order by revenue desc\").df().to_string(index=False))"
```

- **Keep the script.** A number computed in a one-off command can't be rerun when an input is corrected.
- **Print the inputs beside the result.** Check two rows by hand before trusting two hundred.
- **Round at the end, once**, and to what the inputs support. Inputs given to the nearest million don't yield a growth rate to two decimals.
- **Percent change** is `(new - old) / old`. Say which year is the base.
- **Growth over several years**: give the compound annual rate, `(end / start) ** (1 / years) - 1`, and name the first and last year.

## Stating a computed figure

Cite the inputs and say what you did:

```markdown
Revenue per employee rose from about $918,000 to about $1.07 million, computed from each year's revenue[^q7][^q8] and year-end headcount.[^q9][^q10]
```

- A figure a source states is quoted, not recomputed. If your result differs from the source's own, say so and say why.
- A figure only you computed is labelled "computed" or "calculated", with its inputs cited.
- An estimate that rests on an assumption states the assumption in the same sentence.

## What not to conclude

- **A difference isn't a trend.** Two points make a change. Say "rose from A to B", not "is rising".
- **A correlation isn't a cause.** Two series that move together may share a third driver.
- **A small sample isn't a population.** Give the number of observations with any average or share.
- **An average hides its spread.** Give the median or the range when the data are skewed, as incomes and company sizes are.
- **Don't try methods until one gives the answer you expected.** Decide what to compute before looking at the result, and report what it shows.
- **Don't fill gaps.** A missing year stays missing. Interpolating it invents data.

## Mistakes to avoid

- Typing numbers from memory of a source into a CSV. Copy them from the saved source and record the quote.
- Mixing units in one column.
- Reporting more digits than the inputs have.
- Dropping rows that don't fit without saying which and why.
- Computing in the report's prose. Do the arithmetic in the script and paste the result.
