---
name: lead-scoring
description: Turning the people the searches found into a ranked list. How leads dedupe, leads score and leads select work, how to read the spread of scores, what to change when the wrong people lead, and how to write a rationale. Read before scoring, and again when the scores look wrong.
---

# Lead scoring

The searches leave one file per query in `leads/`. Three commands turn them into the list you hand in, and a fourth answers questions about them. Run them in the project directory.

```bash
leads status                      # the searches so far, and how far the list has got
leads dedupe                      # leads/*.jsonl -> work/deduped.jsonl, one row per person
leads score                       # work/deduped.jsonl + icp.json -> work/scored.jsonl
leads select --limit 10           # work/scored.jsonl -> out/prospects.jsonl, with a rationale each
leads sql "select name, title, company, score, grade from scored order by score desc limit 15"
```

Run `leads dedupe && leads score` again after every new search or change to `icp.json`. Both read everything from scratch, so nothing goes stale.

## What each step does

- **Dedupe** treats two rows as one person when their LinkedIn URLs name the same profile, whatever the subdomain, the case or the query string. The merged row keeps each field from the first search that had it, and `hits` counts the searches that found the person. Someone several different searches found is usually a strong match.
- **Score** gives each person 0 to 100: the share of the points on offer for the criteria `icp.json` defines. Titles are worth 40, seniority 20, keywords 20, location 10 and a named target account 10. `references/rubric.md` has the exact rules.
- **Grades** are A from 70, B from 45, C from 25 and skip below. Anyone the profile excludes, or who works at an existing customer, is graded skip whatever they scored, with the reason in `excluded`.
- **Select** takes the best scores that aren't excluded, at most two people from one company, from 45 up, and writes each with a rationale listing the criteria they met.

## Reading the spread

Look before you select. `leads score` prints how many leads got each grade, and these show who they are:

```bash
leads sql "select grade, count(*) from scored group by all order by 1"
leads sql "select name, title, company, score, reasons from scored order by score desc limit 15"
leads sql "select name, title, company, score from scored where grade = 'C' limit 10"
leads sql "select company, count(*) n from scored where grade in ('A', 'B') group by all order by n desc limit 10"
```

`references/queries.md` has more, including how to see what each search contributed.

What good looks like: the top ten are people you would have picked by hand, there are at least as many A and B leads as the list needs, and the C leads are plainly weaker for a reason you can name.

## When the wrong people lead

| What you see | What to change |
| --- | --- |
| Nearly everyone is A | The profile is too loose. Add titles that separate buyers from the rest, or narrow `seniority` |
| Nearly everyone is C or skip | The titles don't match how people write them, or the searches were off. Look at the titles in `scored`, then fix `titles` or search again |
| Right titles, wrong industry | Add the industry's own words to `keywords`, and say the industry in the search queries |
| Good people excluded | Read `excluded`. An `excludeTitles` word such as "assistant" also catches "Assistant Vice President" |
| One company fills the list | Leave `--per-company` at 2, or lower it to 1 for a list across accounts |
| Too few people at 45 or more | Search for more people first. Lower `--min-score` only when the remaining leads are still people you would contact |
| A senior person scores low | Check `seniority` in `scored`. An unusual title reads as `ic`, and adding it to `titles` fixes it |

Change `icp.json`, not the scores. A score edited by hand is gone the next time `leads score` runs.

## Selecting

```bash
leads select --limit 10
leads select --limit 10 --where "seniority in ('vp', 'c_level')"
leads select --limit 10 --per-company 1 --min-score 60
```

`--where` takes any SQL condition over the `scored` table. If fewer people come back than the limit, the command says so: search more before loosening anything.

## The rationale

Each row of `out/prospects.jsonl` has a `rationale` built from the criteria the person met. It is correct and dull. Where a search or your research showed more, replace it with one sentence that a salesperson could act on: who the person is to the purchase, and the evidence.

- Weak: "Matches the ICP."
- Better: "Runs the 40-person support team at a B2B payroll company, the size where ticket routing breaks down."

Edit the file with the `edit` tool. Change only `rationale`: a row whose `name` or `linkedinUrl` differs from what a search returned is refused when you submit.

## Mistakes to avoid

- Selecting before looking at who scored high. The score is only as good as `icp.json`.
- Lowering `--min-score` to fill the list with people nobody would contact. A shorter list is a better result than a padded one.
- Writing a prospect into `out/prospects.jsonl` by hand. Only people a search returned can be submitted.
- Claiming something in a rationale that no search result or research note shows.
- Scoring on anything sensitive: health, religion, politics, finances, family. Never add such a word to `keywords` or `excludeTitles`.
