---
name: report-writing
description: Writing report.md so that a reader gets the answer first and a reviewer who sees only the ledger and the report finds every row answered and supported. Structure by kind of request, sentences that state findings, figures, confidence, disagreements, gaps, and a last read before finish. Read before writing the report.
---

# Report writing

The report has two readers. The requester wants the answer, how sure it is, and what it rests on. The reviewer reads only the ledger and the report, and marks each row unanswered or unsupported. Write for the first and you mostly satisfy the second, as long as every row's answer is somewhere a reader can find it and every claim carries its citation.

## Before writing

1. Run `res quotes`. These are the claims you can make. A point with no quote behind it is a gap to fill or to name, never a sentence to write anyway.
2. Write one sentence per ledger row that answers it. If you can't, the row isn't ready.
3. Write the answer to the whole request in two or three sentences. That is the report's opening, and everything after it supports it.

## Shape

Copy `starters/report.md` to `report.md` and fill it in.

| Part | Holds |
| --- | --- |
| `# Title` | The subject and the period, in the requester's terms |
| Opening paragraph | The answer, with its main figures cited. No background first |
| One `##` section per finding | The finding as the heading, then the evidence |
| `## What couldn't be established` | Each gap, what was tried, and what would settle it. Only when there are gaps |

`references/structures.md` gives the section order for a lookup, a comparison, an overview, a timeline and a recommendation.

- **Order sections by what matters to the requester**, not by the order the rows were researched.
- **Every ledger row is answered in an obvious place.** A reader holding the row's question should find its answer from the headings alone.
- **No source list, no footnotes, no web addresses.** They are written for you from the `[^qN]` markers.
- **Length follows the request.** A lookup is a few paragraphs. A broad question is a few pages. Nothing is added to look thorough.
- **Write in the language of the request.**

## Sentences

- **State the finding, then support it.** "Revenue rose 12% in fiscal 2025, to $4.2 billion.[^q7]" comes before how the company explains it.
- **One claim, one citation, right after it.** A paragraph of five claims with one marker at its end supports one of them.
- **Say what the source says and no more.** `citation-and-quoting` shows how a claim outruns its quote.
- **Name things.** "Accuracy", "latency" or "revenue", not "performance". The company's name, not "the firm" in one sentence and "the vendor" in the next.
- **Keep one term for one thing** from start to finish.
- **Cut filler and intensifiers**: "very", "really", "it is worth noting that", "plays a key role". If the sentence means the same without the word, the word goes.
- **Keep the subject near its verb**, and put what the reader already knows before what is new.

## Figures

- Give the number with its unit, its period and its base: "12% above fiscal 2024", "4,100 employees at year end".
- Use absolute dates. "In March 2026", not "last month".
- Round to what the source supports, and the same way throughout.
- Three or more comparable figures go in a pipe table, with the unit in the column heading and a citation in each row.
- A computed figure says it is computed and cites its inputs. `data-analysis` covers how.
- A chart goes on its own line with the finding as its caption. `charts` covers when one is worth making.

## Confidence, disagreement and gaps

- **Say how sure each finding is, in words a reader can act on**: "Acme's filing states", "two independent surveys agree", "one trade publication reports, and nothing else confirms".
- **Show both sides where sources disagree**, each cited, with the reason they differ if you found it and which you weight more.
- **Name a gap plainly**: what the report couldn't establish, what was tried, and what would settle it. Then name the row under `unmet` when you call `finish`.
- **Keep fact, inference and opinion apart.** What a source states is cited. What you conclude from several is marked as your reading ("taken together, these suggest").
- **Don't turn an association into a cause, a forecast into a fact, or "no evidence found" into "it didn't happen".**

## Before finish

Read the report once as the reviewer will, with only the ledger beside it:

1. For each row, point at the sentence that answers it. If you have to search, move it or add a heading.
2. For each answer, check its marker and read the quote with `res quotes`. Does the quote say that?
3. Check the opening still matches the body. Figures changed late are the usual break.
4. Run `res cite check`.
5. Run `res cite render --out -` and read the footnotes once, as the requester will see them.

## Mistakes to avoid

- Background before the answer.
- A section per source or per researcher, instead of per finding.
- Restating the ledger's questions as headings with thin answers beneath.
- Hedging every sentence. Say what is known firmly, and put the doubt where the doubt is.
- A confident summary over a body that says "unclear".
- Ending with a list of sources, a disclaimer, or an offer to do more.
