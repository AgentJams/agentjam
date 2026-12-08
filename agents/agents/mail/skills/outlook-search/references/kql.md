# KQL for Outlook mail

What Microsoft documents for searching messages through Microsoft Graph, and the KQL syntax those searches are written in. KQL is shared with SharePoint search, and its reference describes SharePoint, so treat an operator that is not in the first table as likely to work rather than certain, and confirm it with a count.

## Properties Graph documents for messages

| Property | Matches | Example |
| --- | --- | --- |
| `from` | The sender, by address, display name or alias | `from:randiw` |
| `to` | The To field | `to:randiw` |
| `cc` | The Cc field | `cc:danas` |
| `bcc` | The Bcc field | `bcc:samanthab@contoso.com` |
| `recipients` | The To, Cc and Bcc fields together | `recipients:randiq` |
| `participants` | The sender and every recipient field | `participants:danas` |
| `subject` | Text in the subject line | `subject:has` |
| `body` | Text in the body | `body:excitement` |
| `attachment` | The names of attached files | `attachment:api-catalog.md` |
| `hasAttachments` | `true` when the email has an attachment that isn't inline | `hasAttachments:true` |
| `importance` | What the sender set: `low`, `medium` or `high` | `importance:high` |
| `kind` | The type of item: `email`, `meetings`, `tasks`, `notes`, `docs`, `contacts`, `im`, `voicemail`, `faxes`, `journals`, `posts`, `rssfeeds` | `kind:meetings` |
| `received` | The date the email arrived | `received:07/23/2018` |
| `sent` | The date the email was sent | `sent:07/23/2018` |
| `size` | The item's size in bytes | `size:1..500000` |

A search with no property matches `from`, `subject` and `body`. Results are sorted by the date sent, and one search returns at most 1,000.

## Comparison operators

| Operator | Meaning | Works on |
| --- | --- | --- |
| `:` | Contains the value, or equals it for dates and numbers | Everything |
| `=` | Equals | Everything |
| `<`, `>`, `<=`, `>=` | Before or after, less or more | Dates and numbers |
| `<>` | Does not equal | Everything |
| `..` | Within a range, both ends included. For dates, from the start of the first day to the end of the last | Dates and numbers |

There is never a space between the property, the operator and the value.

## Dates

Dates are `YYYY-MM-DD`, or `YYYY-MM-DDThh:mm:ss` for a time, and are read as UTC. KQL also names these intervals, in double quotes when the name has a space:

| Interval | Covers |
| --- | --- |
| `today`, `yesterday` | That whole day |
| `"this week"` | The current week |
| `"this month"`, `"last month"` | The current month, or the one before |
| `"this year"`, `"last year"` | The current year, or the one before |

So `received="last month"` and `received>=2025-01-01 AND received<=2025-01-31` are both valid.

## Combining

| Write | Meaning |
| --- | --- |
| `from:amy subject:invoice` | Different properties: both must match |
| `from:amy from:david` | The same property: either may match |
| `from:amy AND subject:invoice` | Both, stated |
| `from:amy OR subject:invoice` | Either |
| `subject:invoice NOT from:shop`, `subject:invoice -from:shop` | The first without the second |
| `subject:(invoice OR receipt)` | Several values for one property |
| `subject:"quarterly report"` | A phrase |
| `subject:invoic*` | A prefix. The `*` goes at the end only |

`AND`, `OR` and `NOT` are capitals. A query that is empty, or only operators, is invalid.
