---
name: recent-events
description: Researching what happened lately, where what you remember is out of date and pages copy each other. Fixing today's date and the window, searching by date, counting independent reports rather than echoes, separating what is confirmed from what is said, writing a dated account, and writing a digest of what changed since an earlier brief. Read when a row is about news, a launch, or anything from the last few months.
---

# Recent events

For anything recent, what you already believe is the least reliable source in the project. It stops at some past date, and it feels just as certain about things that have since changed. Every recent claim comes from a page saved in this project, with a date on it.

## Fix the dates first

```bash
date -u +%F
```

1. **Take today's date from the workspace**, not from memory.
2. **Turn the request's words into dates** and write them in your notes: "last month", "recently", "this quarter", "since the launch". With no period given, use the last 30 days for news and the last 12 months for a trend, and say which you used.
3. **Write absolute dates everywhere.** "On 3 March 2026", never "last Tuesday", which is wrong by the time the report is read.

## Searching inside the window

```bash
res search "Acme recall announcement" --category news --since 2026-10-27
res search "Acme recall" --since 2026-10-27 --domain acme.com --domain cpsc.gov
res search "Acme recall customer reports" --since 2026-10-27 --exclude-domain acme.com
```

- **Always pass `--since`** for a recent row, and `--until` when the row is about a past period. Without them the top results are the best-known pages, which are the old ones.
- **Search each kind of place separately**: the organisation itself, the regulator or court or exchange, the news, and the people affected. Each tells a different part.
- **Search the event's own words.** A recall is announced as a "recall" by the regulator, a "voluntary safety notice" by the company and "catching fire" by customers.
- **Search again for what came after**: a correction, a denial, a follow-up, a reversal. `res search "Acme recall correction or denial" --since 2026-11-03`, with the event's own date.
- **An empty window is a result.** If nothing in the period mentions it, say so with the queries tried. Don't widen the window quietly and report older news as recent.

## Which date is which

A page carries several dates, and they are easy to confuse.

| Date | Where to find it | Use |
| --- | --- | --- |
| When the event happened | In the text | The date the report states |
| When the page was published | `published:` at the top of the saved source, or the byline | Whether the page falls in the window |
| When the page was updated | "Updated" near the byline | A page first published years ago can carry this month's date |
| When you saved it | `fetched:` at the top of the saved source | What "as of" means in the report |

Quote the sentence that carries the event's date. A search result's date is the index's guess: open the page with `res fetch` before relying on it.

## Independent reports and echoes

Twenty pages repeating one wire story are one source.

1. **Trace each claim to where it first appeared**: the filing, the statement, the court record, the first outlet to report it. Later pages say "according to" or "first reported by". Follow that.
2. **Cite the origin** once you have it, and the best report that adds something the origin doesn't.
3. **Count as confirmation only reporting that could have been wrong on its own**: a second outlet with its own sources, the organisation's statement, a document.
4. **A claim with one origin is reported, not confirmed**, however many pages carry it. Write "Reuters reported, citing two people familiar with the matter", and say that nothing else was found.

## What people are saying

Forums, social posts and comment threads show what is being said, by whom, and how loudly. They don't show what is true.

- Report reaction **as** reaction: "customers on the company's forum describe", never the content of a post as a fact.
- **Loud is not many.** Likes, upvotes and reposts measure attention in one place. Don't turn them into "most users".
- Quote a post only for what its author can know first hand: their own experience, their own announcement.
- A screenshot of a document isn't the document. Find the document.
- An account's claim about who it is needs the same checking as anything else.

## Stories that are still moving

- **State the "as of" date** in the report's opening: "As of 26 November 2026".
- **First reports are often wrong** on numbers, causes and names. Prefer the latest account from the best source over the earliest from any.
- **Keep apart**: confirmed by a primary source, reported by named outlets, alleged by a party, and unknown.
- **When accounts changed over time, say so**: "Initial reports gave 40 injured; the ministry's statement on 4 November put it at 23".
- **Don't predict.** What a source forecasts is cited as that source's forecast.

## Writing it up

`report-writing/references/structures.md` has the shape for a timeline. Open with where things stand and the date, give the sequence oldest first with each entry's date and citation, then what is confirmed against what is only reported, then what is still open.

## Digests

A digest is one brief in a series on the same subject, and each one reports only what changed since the last. When the project holds `previous-brief.md`, read it before anything else: it is what the requester already knows.

- **Search from the last brief's date**: `res search "<subject>" --since <that date>`, once for each row of the ledger. Then fetch again the pages the last brief rested on, since a price list or a status page changes without any news of it.
- **Set each finding against the last brief.** New is what it doesn't say. Changed is what it says differently, and that gets both values: "raised from 4% to 6% on 12 November". Already reported is left out, however it is reworded.
- **Date every item** with when it happened, not when you found it. Something that happened before the last brief and was missed then is still new to the requester: report it, with its date.
- **Cite what you read in this run.** A brief whose every citation is of an older quote reports nothing new, and `finish` refuses it.
- **Say so when nothing changed**, a line for each row with what you searched and read. Don't pad a quiet week with background.
- **Shape**: a one-line headline of the biggest change, then `## What changed`, newest first, then `## No change`. A first brief, with nothing to compare against, says where things stand instead.

## Mistakes to avoid

- Stating something recent from memory because it "must" still be so: a price, a job title, a version number, who holds an office.
- Reporting an old story as new because a page was updated or reposted this month.
- "Widely reported" over one wire story and its copies.
- Taking a rumour's repetition for its confirmation.
- Missing the correction published two days later.
- Relative dates anywhere in the report.
