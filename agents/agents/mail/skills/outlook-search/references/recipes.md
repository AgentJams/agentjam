# Outlook query recipes

Queries for requests that come up often, each with the `folder` input it goes with. Each is a starting point: count it, read the groups or the sample, and tighten it before a bulk change.

## Cleaning up

| Request | Query | Folder |
| --- | --- | --- |
| Everything from one sender in the inbox | `from:news@example.com` | `inbox` |
| A sender's mail from before this year | `from:news@example.com received<2026-01-01` | `inbox` |
| Last year's mail from a sender | `from:news@example.com received="last year"` | `inbox` |
| Large emails | `size>10000000` | Left out |
| Old mail with attachments | `hasAttachments:true received<2024-01-01` | Left out |
| Low-importance mail | `importance:low` | `inbox` |

A sender with more than 1,000 emails is cleaned up one date range at a time. Write the range as `received>=2024-01-01 AND received<2025-01-01` or `received:2024-01-01..2024-12-31`. Without the `AND`, `received>=2024-01-01 received<2025-01-01` matches either bound, which is every email.

## Finding a kind of mail

| Request | Query | Folder |
| --- | --- | --- |
| Invoices and receipts | `subject:(invoice OR receipt OR "order confirmation")` | Left out |
| Invoices with a PDF | `subject:invoice attachment:pdf` | Left out |
| Meeting invitations | `kind:meetings` | `inbox` |
| Mail with one person, either direction | `participants:amy@example.com` | Left out |
| Mail from a company, any address | `from:example.com`, counted first to confirm it matches the whole domain | Left out |

## Following up

| Request | Query | Folder |
| --- | --- | --- |
| What the owner sent in a period | `sent>=2026-01-01` | `sentitems` |
| What the owner sent to one person | `to:amy@example.com` | `sentitems` |
| What one person sent back | `from:amy@example.com received>=2026-01-01` | `inbox` |

## A day's mail

For a briefing over one day, bound both ends and say `AND`: `received>=2026-01-05T08:00:00 AND received<2026-01-06T08:00:00`. The times are UTC.
