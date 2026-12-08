---
name: academic-literature
description: Answering a question from research papers. Finding papers with res search and the open scholarly indexes, confirming a paper exists and is the one you mean, reading the paper rather than its abstract, preprints and retractions, weighing studies, and synthesising by finding. Read when a row asks what research or studies show.
---

# Academic literature

Two things go wrong with research questions more than any other. A paper is cited that doesn't exist, or doesn't say what is claimed. And one study is reported as what "research shows". Both are avoided the same way as everywhere else: a paper counts once it is saved and quoted, and a finding is weighed by what kind of evidence stands behind it.

## Finding papers

Search for the kind of study that would answer the row, in the field's own words:

```bash
res search "randomized controlled trial of remote work effect on employee productivity" --category publication --num 10
res search "systematic review remote work productivity" --category publication --since 2021-01-01
```

1. **Look for a review first.** A systematic review or meta-analysis has already gathered the studies. Read it, then the two or three studies it leans on most.
2. **Follow references both ways.** The papers a good paper cites, and the later papers that cite it.
3. **Search a second way.** The open indexes in `references/indexes.md` answer `res fetch` with records you can quote: titles, years, journals, identifiers, and whether a paper was retracted. One search engine's ranking is not the literature.
4. **Include preprints, and label them.** In fast fields the newest work is only a preprint. It hasn't been reviewed, and the report says so.

Write down in your notes where you searched, with what queries, on what date, and roughly how many results you looked through. A review that can't say how it searched can't say what it might have missed.

## Is it the paper, and does it exist

Never cite a paper from memory, and never from another paper's reference list alone.

1. Save its record: `res fetch "https://api.crossref.org/works/10.1038%2Fnature12373"` (the DOI, with its `/` written `%2F`), or the paper's own page.
2. Check the title, the first author, the year and the journal against what you meant to cite. A DOI that resolves can still belong to a different paper.
3. Check for a correction or retraction. `references/indexes.md` shows where each index records one. Write "no notice found in the indexes checked", which is what you know, and not "never retracted".
4. A preprint and its published version are one study. Cite the published one, and count them once.

A paper you can't find a record for is not cited. Say that a claim is commonly attributed to it and that the source couldn't be located.

## Read the paper, not the abstract

An abstract says what the authors want remembered. The results say what was found.

```bash
res fetch https://arxiv.org/abs/2103.15348
res pdf https://arxiv.org/pdf/2103.15348 --pages 5-9
grep -n -i "confidence interval\|sample\|n =" sources/s9.md
```

- Quote the **results** for a finding: the effect, its size, its uncertainty, the sample.
- Quote the **methods** for who was studied and how.
- Quote the **limitations** the authors state. They are usually the honest part.
- When only the abstract is open to read, say so in the notes, quote the abstract, and lower the confidence.
- Never get around a paywall. Look for the authors' own copy, a preprint, or the funder's repository, or work from the abstract and say so.

## Weighing studies

| Ask | Why it matters |
| --- | --- |
| What design? | A randomised experiment can show cause. A survey or an observational comparison shows association |
| Who, and how many? | Forty students in one lab are not the workforce |
| Compared with what? | A result with no comparison group has nothing to be larger than |
| How big, and how certain? | A "significant" effect can be too small to matter, and a large one can come with an interval that includes zero |
| Has anyone repeated it? | A single unrepeated finding stays tentative, however widely it is quoted |
| Who paid, and who gains? | Funding by an interested party is a reason to look for an independent study |
| Reviewed or preprint? | Say which |

Reviews outrank single studies, larger and better-designed studies outrank smaller ones, and newer doesn't outrank better. `source-evaluation` has more on reading statistics.

Don't score papers by counting citations. A much-cited paper may be cited because it was wrong.

## Writing it up

- **Organise by finding, not by paper.** "Three field experiments found gains of 5 to 13%[^q4][^q9][^q12], while two surveys found none[^q15][^q17]" says something. A paragraph per paper says nothing the reader can use.
- **Say how many studies, of what kind, point which way.**
- **Say where studies differ and what differs between them**: the population, the measure, the period, the design.
- **Name the authors and year in the sentence** when a particular study carries the claim: "Bloom and colleagues (2015) found". The citation still goes through `[^qN]`.
- **Keep the authors' own strength of claim.** "Is associated with" stays "is associated with".
- **Say what hasn't been studied.** An absence of studies is a finding, as long as you say how you looked.

## Mistakes to avoid

- A reference written from memory, however sure you are of it.
- Citing a press release or a news story for what a paper found.
- Treating a preprint as settled, or a retracted paper as standing.
- Counting a preprint and its published version, or two papers on the same participants, as two studies.
- Reading an index's empty answer as "no such paper". Indexes cover different fields, and a refused or throttled request also comes back empty-handed.
- "Studies show" over one study.
