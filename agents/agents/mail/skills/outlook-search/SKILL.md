---
name: outlook-search
description: Writing Outlook search queries for every tool that takes a "query", such as countEmails, listEmails and previewBulkChange. KQL property restrictions for sender, recipients, subject, dates, size and attachments, how they combine, the folder input, and the limits of Microsoft Graph's search. Read before writing an Outlook query.
---

# Outlook search

A query is Keyword Query Language (KQL), sent to Microsoft Graph's message search. Every tool that takes a `query`, from `countEmails` and `listEmails` to `previewBulkChange`, runs it over every match, not one page, so a query that is slightly too wide reaches far more mail than a search result shows. Write it narrow, count first, and read the dry run's sample before applying anything.

## Words and properties

A bare word matches the sender, the subject and the body. A property restriction matches one field, and is written `property:value` with no space on either side of the colon. With a space, the property name is searched as a word.

| For | Write |
| --- | --- |
| The sender | `from:amy@example.com` |
| A recipient | `to:`, `cc:`, `bcc:`, or `recipients:` for any of the three |
| Anyone on the email | `participants:amy@example.com` |
| Words in the subject or body | `subject:invoice`, `body:refund` |
| When it arrived or was sent | `received>=2025-01-01`, `sent<2025-03-01` |
| Attachments | `hasAttachments:true`, `attachment:report.pdf` |
| Size in bytes | `size>5000000`, `size:1..500000` |
| Importance | `importance:high` |
| The kind of item | `kind:email`, `kind:meetings` |

People are matched by address, display name or alias. The properties, their values and the comparison operators are in `outlook-search/references/kql.md`, and worked queries are in `outlook-search/references/recipes.md`.

## How terms combine

1. Different properties must all match: `from:amy@example.com hasAttachments:true`.
2. **The same property twice matches either one.** `from:amy from:david` is mail from Amy or from David. A date range therefore needs `AND` between its two bounds: `received>=2025-01-01 AND received<2025-02-01`.
3. `AND`, `OR` and `NOT` work in capitals only. In lower case they are searched as words.
4. A leading `-` excludes, like `NOT`: `subject:invoice -from:shop.example`.
5. Double quotes match a phrase: `subject:"quarterly report"`. A trailing `*` matches a prefix, `subject:invoic*`, and a leading `*` does not work.

## The folder input

KQL here has no property for a folder. Set the tool's `folder` input to search one folder: `inbox`, `sentitems`, `drafts`, `archive`, `deleteditems` or `junkemail`. Left out, the search covers every folder, the deleted items included, so a cleanup of the inbox should set `folder` to `inbox`.

## Limits to plan around

1. **A search returns at most 1,000 emails.** A plan that reports 1,000 matches has likely been cut off. Narrow it by date, apply it, and run the next range.
2. **There is no documented property for read state or for categories.** To act on unread mail, match by sender and date and mark it read, which leaves read mail as it is. The agent's own label search uses `category:`, which Graph's documentation does not list, so confirm a `category:` query with a count before relying on it.
3. **Matches are single emails, not conversations,** and a bulk plan changes the emails that match, not the rest of their threads.
4. **Results come newest first by the date sent,** which is the order of a dry run's sample.
5. **Dates are UTC.** `received>=2025-01-01` starts at midnight UTC.

## Before a bulk change

1. Count with `countEmails`, grouped by sender when the request names a kind of mail rather than one sender. A group you did not expect means the query is too wide.
2. Prefer a sender's address over free words. `newsletter` matches every email whose sender, subject or body has the word.
3. Bound the query in time when the request does.
