# Gmail query recipes

Queries for requests that come up often. Each is a starting point: count it, read the groups or the sample, and tighten it before a bulk change.

## Cleaning up

| Request | Query |
| --- | --- |
| Everything from one sender | `from:news@example.com` |
| A sender's mail older than a year | `from:news@example.com older_than:1y` |
| Old promotions still in the inbox | `category:promotions in:inbox older_than:6m` |
| Unread mail nobody will read now | `is:unread in:inbox older_than:3m -is:starred -is:important` |
| Mailing-list mail from one list | `list:info@example.com` |
| Large emails | `larger:10M` |
| Old mail with big attachments | `has:attachment larger:5M older_than:2y` |
| Social notifications | `category:social older_than:1m` |

A cleanup that should spare what the owner cares about adds `-is:starred -is:important` and, when they label what matters, `has:nouserlabels`.

## Finding a kind of mail

| Request | Query |
| --- | --- |
| Invoices and receipts | `{subject:invoice subject:receipt subject:"order confirmation"} newer_than:1y` |
| Invoices with a PDF | `subject:invoice filename:pdf` |
| Purchases, where the mailbox uses tabs | `category:purchases` |
| Calendar invitations | `filename:ics` |
| Travel bookings, where the mailbox uses tabs | `category:reservations` |
| Mail from a company, any address | `from:example.com`, counted first to confirm it matches the whole domain |

## Following up

| Request | Query |
| --- | --- |
| What the owner sent in the last two weeks | `in:sent newer_than:14d` |
| What the owner sent to one person | `in:sent to:amy@example.com` |
| Unread mail in the main inbox tab | `is:unread in:inbox category:primary` |
| Mail from one person still unread | `from:amy@example.com is:unread` |

## A day's mail

For a briefing over the last day, `newer_than:1d` counts back 24 hours from now. For a calendar day in the owner's time zone, use seconds since 1970 for both ends: `after:1767225600 before:1767312000`.
