---
name: gmail-search
description: Writing Gmail search queries for every tool that takes a "query", such as countEmails, listEmails and previewBulkChange. How terms combine, the operators for sender, date, label, category, status, size and attachments, and where the API's search differs from Gmail's search box. Read before writing a Gmail query.
---

# Gmail search

A query is what you would type in Gmail's search box. Every tool that takes a `query`, from `countEmails` and `listEmails` to `previewBulkChange`, runs it over every match, not one page, so a query that is slightly too wide reaches far more mail than a search result shows. Write it narrow, count first, and read the dry run's sample before applying anything.

## How terms combine

| To match | Write | Example |
| --- | --- | --- |
| Every term | Terms separated by spaces | `from:amy@example.com has:attachment` |
| Any term | `OR` in capitals, or braces | `from:amy OR from:david`, `{from:amy from:david}` |
| Everything except | A leading `-` | `category:promotions -from:shop.example` |
| Several words under one operator | Parentheses | `subject:(invoice receipt)` |
| An exact phrase | Double quotes | `"your order has shipped"` |

## The operators you will use most

| For | Write |
| --- | --- |
| Who sent or received it | `from:`, `to:`, `cc:`, `bcc:`, with an address, a name or `me` |
| Words in the subject | `subject:` |
| A date range | `after:2025/01/31 before:2025/03/01` |
| Age | `older_than:1y`, `newer_than:7d`, in `d`, `m` or `y` |
| A label | `label:receipts` |
| An inbox tab | `category:promotions`, `category:social`, `category:updates`, `category:forums` |
| Read state and flags | `is:unread`, `is:read`, `is:starred`, `is:important` |
| Attachments | `has:attachment`, `filename:pdf` |
| Size | `larger:10M`, `smaller:1M` |
| A mailing list | `list:info@example.com` |
| Where it is | `in:inbox`, `in:sent`, `in:archive`, `in:anywhere` |

The full list is in `gmail-search/references/operators.md`, and worked queries for common requests are in `gmail-search/references/recipes.md`.

## What differs from the search box

1. **Matches are single emails, not conversations.** A query matches each email on its own, and a bulk plan changes the emails that match, not the rest of their threads. `-is:starred` matches every unstarred email, even one in a thread that has a starred email.
2. **The trash and spam are left out** unless the query names them with `in:trash`, `in:spam` or `in:anywhere`.
3. **Dates are read as midnight Pacific time.** When the boundary matters to the hour, use seconds since 1970 instead of a date: `after:1388552400`.
4. **Aliases are not expanded.** Mail sent from an alias of an address does not match that address. Name each address: `{from:amy@example.com from:amy@example.org}`.
5. **Drafts match too.** A bulk plan skips them and reports how many it skipped.

## Before a bulk change

1. Count with `countEmails`, grouped by sender when the request names a kind of mail rather than one sender. A group you did not expect means the query is too wide.
2. Prefer a sender, a list or a label over free words. `newsletter` matches every email that mentions the word.
3. Bound the query in time when the request does: `older_than:` and `before:` keep new mail out of a cleanup.
4. A label whose name has spaces is usually written with hyphens, such as `label:follow-up`. Confirm it with a count, since a label that matches nothing gives zero rather than an error.
