# Open scholarly indexes

These indexes answer a plain web address with a record in JSON. `res fetch` saves the answer as a source, as it stands, so a title, a year or a retraction flag can be quoted from it like any page.

```bash
res fetch "https://api.crossref.org/works?query.bibliographic=remote work productivity field experiment&rows=5"
grep -o '"title":\[[^]]*\]' sources/s12.md
```

Wrap the address in double quotes, since it holds `&`. Spaces are fine: `res` escapes them.

The addresses below follow each index's own documentation. An index changes its interface from time to time, so read the first lines of what was saved before trusting it, and when an address is refused, open the index's documentation page with `res fetch` and correct it.

## Which index for what

| Need | Index | Address |
| --- | --- | --- |
| A paper's record by DOI: title, authors, journal, date | Crossref | `https://api.crossref.org/works/<doi>`, with the DOI's `/` written `%2F` |
| Find a paper by title, author and year | Crossref | `https://api.crossref.org/works?query.bibliographic=<words>&rows=5` |
| Papers on a topic, any field, most cited first | OpenAlex | `https://api.openalex.org/works?search=<words>&sort=cited_by_count:desc&per_page=10` |
| The same, from a date on | OpenAlex | add `&filter=from_publication_date:2023-01-01` |
| Biomedical and life-science papers, with abstracts | Europe PMC | `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=<words>&format=json&resultType=core&pageSize=10` |
| Biology and medicine preprints by topic | Europe PMC | the same, with `SRC:"PPR"` added to the query: `query=organoid AND SRC:"PPR"` |
| A paper with a short summary and an open copy, by DOI | Semantic Scholar | `https://api.semanticscholar.org/graph/v1/paper/DOI:<doi>?fields=title,year,abstract,citationCount,openAccessPdf,tldr` |
| Physics, mathematics and computing preprints | arXiv | `res search "<words>" --domain arxiv.org`, then `res fetch https://arxiv.org/abs/<id>` and `res pdf https://arxiv.org/pdf/<id>` |

Start with Crossref for "does this paper exist and what is it", and with OpenAlex or Europe PMC for "what is there on this topic". Use one or two indexes that fit the field, not all of them.

## Reading the answers

| Index | Where things are | Watch for |
| --- | --- | --- |
| Crossref | `message` holds the record, or `message.items` a list. `title` and `container-title` (the journal) as lists, `author`, `published` (the date, as year, month, day), `DOI`, `type` | A notice of correction or retraction is its own record, with `update-to` naming the paper it changes. The paper's own record may not mention it. An abstract, when there is one, carries HTML tags |
| OpenAlex | `results` holds the list, `meta.count` the total. `title`, `publication_year`, `doi`, `cited_by_count`, `is_retracted`, `type` | The abstract comes as an index of word positions, which can't be read or quoted. Read the paper's own page for the abstract |
| Europe PMC | `resultList.result` holds the list, `hitCount` the total. `title`, `authorString`, `journalInfo` (the journal), `pubYear`, `doi`, and `abstractText` with `resultType=core` | A record's `id` only means something with its `source` beside it |
| Semantic Scholar | The record itself. `title`, `year`, `abstract`, `citationCount`, `openAccessPdf.url`, `tldr.text` | The summary in `tldr` is machine-written. Never quote it for a finding |

## When an index doesn't answer

- **A 429** means the index is throttling, not that nothing was found. Wait and ask once more, or use another index. Semantic Scholar does this often to requests without a key. One request at a time to any one index, and no loops.
- **An empty list** means that index holds nothing under those words. Try fewer, more distinctive words (the title's rarest phrase and the first author's surname), then another index.
- **A 200 that is an error.** Some indexes report a bad request inside an ordinary answer. Read the first lines of what was saved before trusting a count.
- **A refusal that asks for a key or an email.** Leave that index. No key for it is in the sandbox, and none should be put there.
- **A DOI's slash** is written `%2F` in a Crossref address: `https://api.crossref.org/works/10.1038%2Fnature12373`. OpenAlex and Semantic Scholar take the DOI as it is.

## Checking for a retraction or correction

1. `res fetch "https://api.openalex.org/works/https://doi.org/<doi>"` and look for `"is_retracted"`.
2. `res fetch "https://api.crossref.org/works?filter=update-type:retraction&query.bibliographic=<title words>&rows=5"` and look in each notice's `update-to` for the paper's DOI.
3. Open the paper's page at its publisher with `res fetch` and look for a banner or a linked notice.

Report what was checked and what was found. Finding no notice in two indexes is not proof there is none.

## What these are not

- Not full text. The record tells you the paper exists and what it is. The findings are quoted from the paper.
- Not complete. Each index covers some fields and years better than others.
- Not a ranking of quality. Citation counts say a paper is talked about.
