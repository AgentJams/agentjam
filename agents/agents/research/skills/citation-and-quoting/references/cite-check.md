# res cite check, message by message

`res cite check [file]` exits with 0 when every citation stands and with 1 when any doesn't, listing each problem with its line. It checks `report.md` unless a file is given, skips fenced code, and writes what it found to `out/cite-check.json`.

## What it checks

1. Every `[^label]` in the text is the id of a recorded quote.
2. Each cited quote's source is still saved, unchanged since it was saved, and still holds the quoted span.
3. No footnote definition (`[^label]: ...`) is written in the file.
4. Every web address in the text is the address of a saved source.
5. The file cites something, unless `--allow-none` is passed.

## Messages

### `line N: [^x] isn't a recorded quote`

The marker's label isn't an id `res quote` gave out. Usual causes: a number made up while writing, a source id (`[^s4]`) used in place of a quote id, or a label carried over from another project.

Fix: `res quotes` to find the quote you meant, or `res quote <source> "<text>"` to record it, then use the id printed.

### `line N: a footnote is written out by hand`

A line starts with `[^label]:`. Footnotes are generated from the recorded quotes, so a hand-written one would either duplicate or contradict them.

Fix: delete the line. If it held a remark rather than a source, move the remark into the text.

### `line N: https://... isn't a saved source`

The text holds a web address that was never saved, so nothing shows what the page said.

Fix: `res fetch <address>` to save it, then cite a quote from it. If the address was only a pointer ("see also"), take it out or save the page.

### `[^qN]: sources/sN.md was changed after it was saved, so it no longer shows what was read`

A file under `sources/` was edited, so it no longer matches the fingerprint taken when it was saved. Every quote from that source stops standing, not only the one near the edit.

Fix: never edit files under `sources/`. Save the source again with `res fetch <address>`, `res pdf` or `res read`, which restores it under the same id, then run the check again.

### `[^qN]: sN no longer holds the quoted text`

The source was saved again and reads differently now, so the quoted words are gone.

Fix: read the passage as it is saved now and record the quote from that. If the page no longer says it, the claim has lost its support: find another source or take the claim out.

### `[^qN]: its source sN isn't in the index`

The source was removed after the quote was recorded.

Fix: save it again, then record the quote again.

### `Nothing is cited`

The file holds no markers at all.

Fix: record quotes and cite them. Notes that honestly found nothing pass with `--allow-none`. A report never does.

## res quote's refusals

| Refusal | Meaning | Fix |
| --- | --- | --- |
| `sN doesn't hold that text` | The words aren't in the saved source. The nearest passage is shown when one is close | Copy the passage as it is saved, or accept that the source doesn't say it |
| `That quote is too short to be checked` | Under 15 characters | Quote the sentence around the figure |
| `That quote runs N characters` | Over 600 characters | Quote the sentence that carries the claim |
| `There is no source named sN` | Wrong id | `res sources` lists them |

## What the reader sees

`res cite render` writes `out/report.md`: each `[^qN]` becomes a footnote that shows the quoted words and links the source, and a "Sources" list names every source cited, with the date it was read. A marker whose quote doesn't stand is replaced with `[citation not verified]`. The delivered report and every `res export` are made the same way, so a citation that doesn't stand is visible to the reader as one.
