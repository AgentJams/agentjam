# The scoring rubric

`leads score` reads `work/deduped.jsonl` and `icp.json`, and writes `work/scored.jsonl`, best first.

## Points

| Criterion | `icp.json` field | Points | How it is earned |
| --- | --- | --- | --- |
| Title | `titles` | 40 | The best match of the lead's title against any target: exact 40, all words 30, partial 16 |
| Seniority | `seniority` | 20 | 20 for a wanted level, 10 for one level away |
| Keywords | `keywords` | 20 | In proportion to how many of the keywords the profile mentions |
| Location | `locations` | 10 | 10 when the lead's location contains one of the places |
| Target account | `companies` | 10 | 10 when the lead works at a named company |

The score is the points earned divided by the points on offer, as a whole number from 0 to 100. Only criteria with something in their list are on offer. With `titles`, `seniority` and `keywords` filled in and the rest empty, 80 points are on offer, and a lead earning 60 of them scores 75.

A lead with no title is matched on its headline instead. Keywords are looked for in the title, the headline, the company name and the start of the profile's text, as whole words: "ai" doesn't match "maintain".

## Worked example

`icp.json` has titles "Head of Support" and "Director of Customer Support", seniority `vp` and `director`, keywords "saas" and "support", and location "United States".

| Lead | Title | Seniority | Keywords | Location | Score |
| --- | --- | --- | --- | --- | --- |
| Head of Support at a SaaS company, San Francisco, United States | 40 (exact) | 20 (`vp`) | 20 (both) | 10 | 100 |
| Director of Customer Support, London, headline mentions SaaS | 40 (exact) | 20 (`director`) | 20 (both) | 0 | 89 |
| Senior Director, Support Operations, Austin, United States | 16 (partial) | 20 (`director`) | 10 (one) | 10 | 62 |
| Head of Sales, Boston, United States | 0 | 20 (`vp`) | 0 | 10 | 33 |
| Support Intern, with "intern" in `excludeTitles` | 16 (partial) | 0 (`ic`) | 10 (one) | 0 | 29, graded skip |

## Grades

| Grade | Score | Meaning |
| --- | --- | --- |
| A | 70 to 100 | Fits on title and at least one more criterion. Contact first |
| B | 45 to 69 | Fits in part. Worth contacting when the A leads run out |
| C | 25 to 44 | A weak fit, usually the right level in the wrong job, or the reverse |
| skip | under 25, or excluded | Leave out |

## Exclusions

A lead is excluded, and graded skip whatever it scored, when:

- its company is in `excludeCompanies`, compared without legal suffixes or punctuation, so "Acme, Inc." is "acme";
- its title contains a word or phrase in `excludeTitles`;
- its company, or its company's domain, is in the customer list `leads customers` read.

`excluded` holds the reason. `leads select` never picks an excluded lead.

## Fields of work/scored.jsonl

`key` (the LinkedIn profile's slug), `name`, `linkedinUrl`, `title`, `company`, `companyDomain`, `location`, `headline`, `text`, `hits`, `queries`, `companyKey`, `seniority`, `score`, `grade`, `reasons` (a list of the criteria met) and `excluded`.

`companyDomain` is filled from `domains` in `icp.json` when the lead's company is listed there.
