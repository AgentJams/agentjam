---
name: comparison-matrix
description: Comparing options side by side. Fixing the options and the criteria before reading, defining each criterion so that every option is measured the same way, filling the matrix cell by cell from sources, marking what is unknown, and turning it into a recommendation by use case. Read first on a comparison, and whenever a row sets two or more things against each other.
---

# Comparison matrix

A comparison is only fair when every option is measured the same way. Decide what is compared and how before reading about any one option, because the first option you read about otherwise sets the terms for the rest.

## Fix the options and the criteria first

- **Options.** Take the ones the request names. When it leaves them open, pick three to six, include the one most people already use, and say in the report how you chose.
- **Criteria.** Take what the request says the choice turns on, then add only what a choice of this kind always turns on: what it costs over time, its limits, and how hard it is to leave. Five to ten are enough.
- **Define each criterion as a measurement**: what is counted, in what unit, for which version or plan, as of what date.

| Vague | Defined |
| --- | --- |
| Price | List price in USD per user per month, billed yearly, for the lowest plan with single sign-on, as of November 2026 |
| Speed | Median time to first result on the vendor-independent benchmark named in the brief |
| Support | Hours of staffed support included in that plan, by the vendor's own terms |

- **Compare like with like.** The same plan level, the same period, the same region for every option.

## Fill it cell by cell

The matrix lives in `data/matrix.csv`: one row for each criterion, one column for each option, and the unit beside the criterion.

```csv
criterion,unit,Alpha,Beta,Gamma
List price,USD per user per month,12,15,not published
Single sign-on included,yes or no,yes,no,yes
Data export,formats,"CSV, JSON",CSV,not found
```

- **Every cell comes from a saved source**, with a quote recorded as in `citation-and-quoting`. In the report's table the quote's id follows the value.
- **One researcher for each option** usually works best, since an option's facts sit on its own pages. Give every researcher the same definitions, word for word.
- **Unknown is a value.** Write `not published` when the option's own pages don't say, and `not found` when nothing does. Never leave a cell empty and never fill one with a guess.
- **Take an option's word for what it offers and what it charges.** Don't take its word for how it compares: "fastest" and "most secure" need a source that isn't the vendor.
- **Never fill a cell from a competitor's comparison page.**
- **Date what changes.** Prices, versions and limits carry the date they were read.

## Read the matrix

- **Say which criteria separate the options** and which don't. A row where every cell is the same decides nothing.
- **Don't add up scores** unless the requester gave weights. A total hides the one criterion that rules an option out.
- **Recommend by use case**: "if cost matters most, Beta. If you need single sign-on, Alpha or Gamma." Name what each choice gives up.
- **Call a tie a tie.**

## Writing it up

1. The answer first: the recommendation by use case, in a short paragraph.
2. The matrix as a table, each cell cited.

```markdown
| Criterion | Alpha | Beta | Gamma |
| --- | --- | --- | --- |
| List price, USD per user per month | 12[^q3] | 15[^q8] | not published |
| Single sign-on included | yes[^q4] | no[^q9] | yes[^q14] |
```

3. A short section for each criterion that separates the options.
4. What couldn't be found, and where you looked.

`data/matrix.csv` is delivered with the report. `res export --to xlsx` makes a workbook from the tables under `data/` when the requester wants one.

## Mistakes to avoid

- Comparing one option's top plan with another's entry plan.
- Choosing the criteria after reading, to suit a favourite.
- A price with no date, or last year's price beside this year's.
- Declaring a winner where the matrix shows a trade-off.
- Dropping an option quietly because its cells were hard to fill.
