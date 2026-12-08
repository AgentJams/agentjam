---
name: icp-definition
description: Turning a request into an ideal customer profile the scorer can use. What a profile has to pin down, how to write icp.json, how to draw a profile from a customer list, and the mistakes that make a profile match everyone. Read before writing icp.json.
---

# ICP definition

An ideal customer profile says who is worth contacting and who isn't, precisely enough that `leads score` can sort a few hundred people without you reading each one. It is two things: one sentence a person can repeat, and `icp.json`, the checklist the scorer applies.

## What a profile pins down

Answer these in order. Each answer narrows the next.

1. **The problem.** What does the thing being sold fix, and what does it cost to leave unfixed? If the request doesn't say, find out with `searchWeb` before anything else.
2. **The company.** Which kind of company has that problem badly enough to pay: industry, size or stage, where it is. Pick the narrowest group that plausibly buys, not every group that could.
3. **The person.** Three people matter and they are often different: who feels the problem daily, who owns the budget for it, and who signs. Target the one who owns the budget, and the one who feels it when the company is small.
4. **The signal.** What would make now the right time: hiring for the role, a funding round, a new leader, a tool change. A signal is a reason to write, so note it in the summary even though the scorer doesn't score it.
5. **The disqualifiers.** Who looks right and isn't: the requester's own company, its competitors, existing customers, students, recruiters, consultants selling the same thing.

`references/segments.md` goes through choosing the segment and the seniority to aim at for a company's size.

## Writing icp.json

Copy `starters/icp.json` and fill it in:

```bash
cp ../skills/icp-definition/starters/icp.json icp.json
```

| Field | What goes in it | Scored |
| --- | --- | --- |
| `summary` | The profile in one sentence, which is handed in with the list | no |
| `titles` | 3 to 6 job titles, written the way people write them on LinkedIn | 40 points |
| `seniority` | The levels to aim at: `c_level`, `vp`, `director`, `manager`, `ic` | 20 points |
| `keywords` | Words a matching profile mentions: the industry, the product category, a tool | 20 points |
| `locations` | Places, as LinkedIn writes them ("United States", "Greater London") | 10 points |
| `companies` | Named target accounts, when the request is about specific companies | 10 points |
| `excludeCompanies` | Companies nobody should be contacted at | excludes |
| `excludeTitles` | Words that rule a title out ("intern", "recruiter", "student") | excludes |
| `domains` | Company name to website domain, for every company whose domain you learned | fills `companyDomain` |

Leave a list empty when the request doesn't constrain it. A criterion with an empty list isn't scored, so nobody is marked down for it. `references/titles.md` lists how titles vary by function and how the scorer reads seniority from a title.

## From a customer list

When the requester attached their customers, `leads customers` has already read the list, printed what the customers have most in common, and drafted `icp.json` from it.

- Trust the common pattern, not the outliers. Three enterprise logos among forty small agencies don't make the profile "agencies and enterprises".
- The draft takes the most frequent titles and industries literally. Add the variants of those titles, drop a title that is only there once, and replace an industry label nobody writes on a profile ("Computer Software") with words they do ("SaaS").
- The customers themselves are excluded when leads are scored, so don't add them to `excludeCompanies`.
- If the list has no titles, find out who buys at two or three of the customers with `searchWeb` and write the titles yourself.

## What good looks like

- A stranger could decide in ten seconds whether a given LinkedIn profile fits.
- The profile says no to someone. If every person a search returns would pass, it isn't a profile yet.
- After `leads score`, the top ten are people you would pick by hand, and the grades spread out: some A, more B, a tail of C and skip.

## Mistakes to avoid

- **One title.** "VP of Sales" misses "Head of Sales", "Chief Revenue Officer" and "Sales Director". List the variants.
- **Titles in the request's words.** The request says "revenue leaders"; nobody's title does.
- **Seniority that ignores company size.** The buyer at a 20-person company is a founder; at 5,000 people the same purchase belongs to a director.
- **Keywords that never appear on a profile.** "Series B" and "product-led" are how investors and marketers talk. People write their industry, their product and their tools.
- **No exclusions.** The requester's own staff and competitors show up in every search for their own category.
- **Widening to fill the list.** If too few people score well, search again with better queries before loosening the profile.
