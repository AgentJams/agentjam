# res search, option by option

```bash
res search "<query>" [--num N] [--chars N] [--domain site]... [--exclude-domain site]...
                     [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--category kind]
```

| Option | What it does | Use it when |
| --- | --- | --- |
| `--num N` | How many results, 8 by default, up to 10 | Raise it for a survey of a field. Lower it to 3 to 5 for a lookup on one site |
| `--chars N` | How much of each result's text is kept, 12,000 characters by default | Raise it when the answer sits deep in long pages. Lower it to scan many results cheaply |
| `--domain site` | Only this site. Repeat for several | You know who publishes the fact: `--domain sec.gov --domain acme.com` |
| `--exclude-domain site` | Never this site. Repeat for several | One aggregator or content farm fills the results |
| `--since`, `--until` | Only pages published in the window | Recent events, or what was known at a past date |
| `--category kind` | Favours one kind of page | See below |

## Categories

| Category | Favours |
| --- | --- |
| `news` | News outlets' stories |
| `publication` | Papers and research publications |
| `financial report` | Filings, annual reports and earnings releases |
| `company` | Companies' own sites |
| `personal site` | Blogs and personal pages |
| `people` | Profiles of people |

Leave the category out when you don't know what kind of page holds the answer.

## Sites worth naming

| Question about | Start with |
| --- | --- |
| A US-listed company's figures | `sec.gov`, then the company's investor pages |
| A UK company | `find-and-update.company-information.service.gov.uk` |
| EU law and policy | `eur-lex.europa.eu`, `ec.europa.eu` |
| US law and regulation | `federalregister.gov`, `congress.gov`, the agency's own site |
| Economic statistics | `data.worldbank.org`, `oecd.org`, `ec.europa.eu/eurostat`, `fred.stlouisfed.org`, `bls.gov` |
| Health and medicine | `who.int`, `cdc.gov`, `pubmed.ncbi.nlm.nih.gov`, `cochranelibrary.com` |
| Research papers | `arxiv.org`, `europepmc.org`, and the APIs in the `academic-literature` skill |
| Software and standards | The project's own documentation and repository, `ietf.org`, `w3.org` |
| Court rulings | The court's own site |

A site that isn't on this list is fine. The point is to name the publisher of record when there is one.

## Reading the output

```
s4  Acme Corp 2025 Annual Report
    https://www.acme.example/investors/annual-report-2025 (search, published 2026-02-14, 12,000 characters) -> sources/s4.md
    Total revenue for fiscal 2025 was $4.2 billion, an increase of 12% over...
```

- `s4` is the source's id. `res quote s4 "..."` quotes from it.
- `search` means the saved text is an excerpt. `res fetch <address>` replaces it with the whole page, keeping the id.
- "Already saved as s4" means another search or researcher found it first. Use that id.
- "no text came back" means the search knows the page but couldn't read it. Read it with `res fetch`.

Every search is also logged under `sources/searches/`, so the queries a report rests on can be listed later.

## When results are poor

| Symptom | Change |
| --- | --- |
| On topic, wrong kind of page | Name the kind of document in the query, or add `--category` |
| Right kind, wrong period | Add `--since` and `--until`, and the year in the query |
| Aggregators and summaries | `--domain` with the publisher of record, or `--exclude-domain` |
| Nothing relevant | Use the source's own vocabulary, or search for the document that would contain the fact rather than the fact |
| The same few pages each time | Ask from a different side: the regulator's, the critic's, the customer's |
