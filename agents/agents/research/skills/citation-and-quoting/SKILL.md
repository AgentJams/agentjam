---
name: citation-and-quoting
description: Tying every claim to a source's own words with res quote and [^qN] markers. Choosing the span that carries a claim, quoting figures and tables, what one quote can support, computed and combined claims, and fixing what res cite check refuses. Read before recording quotes or writing a cited sentence.
---

# Citation and quoting

A claim counts when a saved source says it, in the source's own words. `res quote` records those words and refuses any the source doesn't hold. The report cites a recorded quote, and the reader gets a footnote that shows the quote beside the claim. Nobody has to take the report's word for anything.

## The mechanics

```bash
grep -n -i "total revenue" sources/s4.md
res quote s4 "Total revenue for fiscal 2025 was \$4.2 billion, an increase of 12% over fiscal 2024"
```

`res quote` prints the quote's id, such as `q7`. Cite it right after the claim it supports:

```markdown
Acme's revenue rose 12% in fiscal 2025, to $4.2 billion.[^q7]
```

- `res quotes` lists every quote recorded so far, yours and other researchers'. `res quotes --source s4` lists one source's.
- Recording the same span twice gives the same id.
- `res cite check` checks `report.md`. `res cite check notes/<id>/notes.md --allow-none` checks notes.
- Never write `[^q7]: ...` yourself, a "Sources" section, or a web address in the text. Footnotes and the source list are written for you from the quotes you cite, and `res cite check` refuses all three.

## Choosing the span

A quote is 15 to 600 characters of the source, copied exactly. Case, spacing, curly or straight quotation marks, dashes and markdown emphasis don't have to match. Words do.

- **Quote the sentence that carries the claim**, whole enough that it means the same thing on its own. Include the subject, the figure, the unit and the period.
- **Copy, don't retype.** Read the passage with `grep -n` or `sed -n`, then paste it. In `bash`, wrap the quote in double quotes and put a backslash before any `$`, `"` or backtick inside it.
- **Don't join passages with an ellipsis.** Two passages are two quotes.
- **A refused quote usually shows the nearest passage the source holds.** Copy that if it says what you need. If it doesn't, the source doesn't support the claim.

| Source says | Good quote | Poor quote |
| --- | --- | --- |
| A figure in a sentence | The sentence with the figure, unit and period | The bare number, which could be anything |
| A figure in a table | The row as it is saved, label and cells | A sentence you composed from the table |
| A qualified statement | The statement with its qualifier ("excluding one-time items") | The half that suits the claim |
| A long argument | The one sentence that states the conclusion | A whole paragraph |

A table row is quoted with its bars, as it is saved:

```bash
res quote s4 "Total revenue | 4,213 | 3,762"
```

Say in the sentence which column you read, and quote the table's heading row too when the unit or the year matters.

## What one quote supports

One quote supports what it says and nothing more.

- **A claim with two facts needs two quotes**: "Revenue rose 12%[^q7] while headcount fell 4%.[^q9]"
- **A comparison needs a quote for each side.**
- **A computed figure** cites its inputs and says it is computed: "That is $1,020 per employee, computed from revenue[^q7] and year-end headcount.[^q9]"
- **A general statement** ("most analysts expect") needs quotes from several sources, or the one source that itself says so.
- **Your own judgement** ("the more reliable of the two") isn't cited. Make it visibly yours, and cite the facts it rests on.
- **An absence** ("the filing gives no segment figures") can't be quoted. Say what you searched and where.

Sentences that set up, connect or conclude don't need a marker. Every sentence that states something about the world does.

## Wording the claim

The claim must say no more than the quote does.

| Quote | Claim it supports | Claim it doesn't |
| --- | --- | --- |
| "is associated with a 20% lower risk" | is associated with a lower risk | reduces the risk |
| "we expect revenue of $4.5 billion" | the company forecast $4.5 billion | revenue will be $4.5 billion |
| "according to a company spokesperson" | the company says | it is the case that |
| "in a survey of 212 firms" | in one survey of 212 firms | firms generally |

When the reviewer marks a row "unsupported", this is usually why. Weaken the claim to what the quote says, or find a quote that says more.

## Fixing res cite check

`references/cite-check.md` lists each message with its cause and fix. The short version:

| Message | Fix |
| --- | --- |
| `[^q12] isn't a recorded quote` | Record the quote and use the id `res quote` prints. Never number one yourself |
| `a footnote is written out by hand` | Delete the `[^...]: ...` line |
| `https://... isn't a saved source` | `res fetch` the address, or take it out of the text |
| `sources/s4.md was changed after it was saved` | A file under `sources/` was edited. Save the source again with `res fetch`, then record the quote from what is saved |
| `s4 no longer holds the quoted text` | The page reads differently now. Record the quote from what is saved, or drop the claim |
| `Nothing is cited` | The file has claims and no markers. Add quotes, or for notes that found nothing, pass `--allow-none` |

## Mistakes to avoid

- Writing the sentence first and hunting for a quote afterwards. Record quotes while reading, then write from them.
- Citing from memory, or citing a source id (`s4`) instead of a quote id (`q7`).
- Editing a file under `sources/` to make a quote fit. The check notices, and every quote from that source stops standing.
- One marker at the end of a paragraph of five claims.
- Quoting a headline, a search excerpt or an abstract for what only the body establishes.
