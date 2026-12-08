---
name: research-workflow
description: How a research task runs from brief to delivered report. Grouping ledger rows into researcher orders, writing a brief a researcher can act on, reading notes critically, filling gaps, spending the clock, and what finish checks. Read first, before sending researchers out.
---

# Research workflow

The ledger is the contract. Every row is a sub-question the report must answer from saved sources, and the reviewer who decides whether the report goes out reads only the ledger and the report. Work so that each row ends in one of two honest states: answered with a cited claim, or named as a gap with what was tried.

## The run

1. **Read `brief.md` and `ledger.json`.** Note what the requester asked for besides answers: a length, a language, a file format, a chart.
2. **Send researchers out once, with every order.** Researchers of one `research` call work side by side, up to four at a time, so one call with five orders is far quicker than five calls.
3. **Read the notes as an editor.** Look for the three things below, not for confirmation.
4. **Fill what is missing.** A small gap you search yourself. A large one goes back to a researcher with a narrower brief.
5. **Write `report.md`** from the notes, citing the quotes the researchers recorded. `report-writing` covers how.
6. **Run `res cite check`** until it passes, then make any file the requester asked for with `res export`.
7. **Call `finish`.**

`res status` shows where things stand at any point: rows, sources, quotes, notes, report, exports.

## Orders

| Rows | Order |
| --- | --- |
| A row that stands alone | One researcher |
| Rows that share sources, such as revenue and margin from one filing | One researcher for the group |
| A row that needs two unrelated kinds of source | Still one researcher. Say both in the brief |
| A row you can answer from one page you already know | No researcher. Fetch it yourself |

Name each researcher for its subject (`pricing`, `market-size`): its notes go to `notes/<id>/notes.md`, and sending the same id again continues those notes.

A brief is written for someone who has seen nothing else. It says what to find, where to look first, and what a good answer holds. `references/briefs.md` has the pattern and worked examples.

## Reading notes

- **Unanswered rows.** The notes say "gap", or answer a nearby question instead of the row's. Compare each answer with the row's own wording.
- **Weak support.** A claim that rests on one secondary source, an undated page, or a search excerpt. `source-evaluation` covers what to trust for what.
- **Disagreement.** Two researchers, or two sources, give different figures. Don't pick one quietly. Find out why they differ (period, definition, currency, revision) and say so in the report.

A researcher that ran out of steps hands back unchecked notes. Read `notes/<id>/notes.md` before relying on any of it, and run `res cite check notes/<id>/notes.md --allow-none`.

## Spending the clock

- Researchers are cheap and you are not. Searching and reading are theirs. Judging and writing are yours.
- One round of researchers and one targeted second round is the usual shape. A third round rarely pays for itself.
- Once a tool result says you are past the target, stop gathering. Write up what is established, name the gaps, and finish.
- A report that answers five rows well and names one gap beats one that never arrives.

## What finish checks

1. `report.md` exists.
2. `res cite check` passes: every `[^qN]` is a recorded quote its source still holds, no footnote is written by hand, and every web address in the report is a saved source.
3. Each file named under `files` exists and, for a PDF, Word or HTML copy, was exported after the report last changed.
4. The reviewer finds every row answered and supported, and no mistake that breaks the report.

A refusal lists what to fix. Fix it, then call `finish` again. Calling again unchanged only uses up a refusal. When no source settles a row, say so in the report and name the row under `unmet` with what you tried.

## Mistakes to avoid

- Researching yourself what four researchers could do in parallel.
- Briefs that restate the row and nothing else.
- Writing the report from memory of the notes instead of from the notes and their quote ids.
- Answering a broader or easier question than the row asks.
- Hiding a disagreement or a gap. The reviewer finds it, and a hidden gap costs a refusal where a stated one doesn't.
