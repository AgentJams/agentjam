# Queries for leads sql

`leads sql` runs the one DuckDB query that follows it in double quotes, and prints up to 40 rows. Add `--limit 100` to print more, or `--output work/picked.jsonl` to write every row to a file. The tables are the files the other commands write:

| Table | File | One row per |
| --- | --- | --- |
| `raw` | `work/raw.jsonl` | person in a search's file, with `file`, `query` and `seq` |
| `deduped` | `work/deduped.jsonl` | person, with `hits` and `queries` |
| `scored` | `work/scored.jsonl` | person, with `score`, `grade`, `seniority`, `reasons`, `excluded` |
| `prospects` | `out/prospects.jsonl` | person selected |
| `customers` | `work/customers.jsonl` | existing customer, when a list was attached |

A table exists once its file does. `raw` and `deduped` appear after `leads dedupe`, `scored` after `leads score`.

## What the searches found

```sql
-- How much each search added, and how good it was
select r.query, count(*) found, round(avg(s.score)) avg_score, count(*) filter (where s.grade = 'A') a_leads
from raw r join scored s using (key) group by all order by a_leads desc;

-- People more than one search found
select name, title, company, hits, queries from deduped where hits > 1 order by hits desc;
```

A search with a low average score was aimed at the wrong people. Don't repeat it with small changes; describe a different role or a different kind of company.

## Who scored what

```sql
select grade, count(*) from scored group by all order by 1;
select name, title, company, score, reasons from scored order by score desc limit 15;
select title, count(*) n from scored where grade in ('C', 'skip') group by all order by n desc limit 15;
select seniority, count(*) n, round(avg(score)) avg_score from scored group by all order by n desc;
select name, title, excluded from scored where excluded is not null;
```

The third query shows the titles the profile is missing or should exclude.

## Companies

```sql
select company, count(*) n, max(score) best from scored where excluded is null group by all order by n desc limit 15;
select company from scored where companyDomain is null and grade in ('A', 'B') group by all;
```

The second lists the companies of likely prospects whose domain isn't known. Add the ones you learned to `domains` in `icp.json` and score again, since a domain makes finding an email far more likely.

## Against a customer list

```sql
select industry, count(*) n from customers group by all order by n desc;
select s.name, s.title, s.company from scored s join customers c on s.companyKey = c.companyKey;
```

The second shows the people found at existing customers, who are excluded.

## Checking the list before submitting

```sql
select count(*), min(score), count(distinct company) from prospects;
select name, company, rationale from prospects;
```

`jq` reads the same files when a query is more than is needed: `jq -r '.name' out/prospects.jsonl`.
