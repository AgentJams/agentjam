# Skill sources

What the skill files in `skills/` were distilled from. Each guide is written in this agent's own words, for this agent's tools. Nothing is copied from a source, and no code from one is run.

## Repositories

| Repository | Licence | What was read | Skills that drew on it |
| --- | --- | --- | --- |
| [googleworkspace/cli](https://github.com/googleworkspace/cli) | Apache-2.0 | The Gmail skills and recipes under `skills/` (`gws-gmail`, its triage, reply, reply-all, send and watch helpers, and the recipes that label and archive mail, draft an email and create a filter), and the reply helper they describe, `crates/google-workspace-cli/src/helpers/gmail/reply.rs` | `reply-drafting`: who a reply and a reply to everyone are addressed to, the `Re:` subject rule, the headers and thread id that keep a reply in its thread, and saving a draft instead of sending. `gmail-search`: the count before a change, and the search, label, archive order of a cleanup |

The repository's skills are thin wrappers around its command line, so it holds little about search syntax itself. That comes from the providers' documentation below.

## Provider documentation

Public documentation of each provider's search syntax, read for the two search guides.

| Document | Publisher | Skills that drew on it |
| --- | --- | --- |
| [Refine searches in Gmail](https://support.google.com/mail/answer/7190) | Google | `gmail-search`: the operators and what each matches |
| [Searching for messages](https://developers.google.com/workspace/gmail/api/guides/filtering) | Google | `gmail-search`: how the API's search differs from the search box, in dates, aliases and threads |
| [Use the $search query parameter](https://learn.microsoft.com/en-us/graph/search-query-parameter) | Microsoft | `outlook-search`: the message properties Graph searches, the default fields, the order and the 1,000 result limit |
| [Keyword Query Language (KQL) syntax reference](https://learn.microsoft.com/en-us/sharepoint/dev/general-development/keyword-query-language-kql-syntax-reference) | Microsoft | `outlook-search`: property operators, dates and intervals, how terms combine, phrases and prefixes |

## Not from a source

The writing advice in `reply-drafting`, and everything the guides say about this agent's own tools (`countEmails`, `listEmails`, `previewBulkChange`, `saveDraft` and the limits of a bulk plan), is this agent's own.
