# Gmail search operators

Every operator Gmail documents for its search box. The Gmail API accepts most of them in the same form. An operator takes its value straight after the colon, with no space.

## People

| Operator | Matches | Example |
| --- | --- | --- |
| `from:` | The sender | `from:amy@example.com`, `from:me` |
| `to:` | A recipient | `to:john@example.com`, `to:me` |
| `cc:`, `bcc:` | Someone copied, or blind copied | `cc:john@example.com` |
| `deliveredto:` | The address the email was delivered to | `deliveredto:username@example.com` |
| `list:` | A mailing list | `list:info@example.com` |

## Content

| Operator | Matches | Example |
| --- | --- | --- |
| A bare word | The word anywhere in the email | `dinner` |
| `" "` | An exact word or phrase | `"dinner and movie tonight"` |
| `+` | A word exactly as written | `+unicorn` |
| `subject:` | A word or phrase in the subject | `subject:dinner`, `subject:(anniversary party)` |
| `AROUND` | Words near each other, within the given number of words. In quotes, the first word must come first | `holiday AROUND 10 vacation` |
| `has:` | Attachments and linked files: `attachment`, `youtube`, `drive`, `document`, `spreadsheet`, `presentation` | `has:attachment` |
| `filename:` | An attachment's name or file type | `filename:pdf`, `filename:homework.txt` |
| `header:` | A custom header, or a header with a value | `header:X-Google-Calendar-Notification:rsvpWithNote` |
| `rfc822msgid:` | The email with a given Message-ID header | `rfc822msgid:200503292@example.com` |

## Time and size

| Operator | Matches | Example |
| --- | --- | --- |
| `after:`, `newer:` | Received after a date | `after:2004/04/16` |
| `before:`, `older:` | Received before a date | `before:2004/04/18` |
| `older_than:`, `newer_than:` | Older or newer than a period in days `d`, months `m` or years `y` | `older_than:1y`, `newer_than:2d` |
| `size:` | By size, in bytes | `size:1000000` |
| `larger:`, `smaller:` | Larger or smaller than a size, such as `10M` for ten megabytes | `larger:10M` |

A date is `YYYY/MM/DD`. In the API it means midnight Pacific time on that date, and a number of seconds since 1970 is exact in any time zone.

## Place and state

| Operator | Matches | Example |
| --- | --- | --- |
| `label:` | Emails under a label | `label:friends` |
| `has:userlabels`, `has:nouserlabels` | Emails with, or without, a label the owner made. A label is on an email, not on its whole conversation | `has:nouserlabels` |
| `category:` | An inbox tab: `primary`, `social`, `promotions`, `updates`, `forums`, `reservations`, `purchases` | `category:promotions` |
| `in:anywhere` | All mail, the spam and trash included | `in:anywhere movie` |
| `in:archive` | Archived emails | `in:archive payment reminder` |
| `in:snoozed` | Snoozed emails | `in:snoozed birthday` |
| `in:inbox`, `in:sent`, `in:drafts`, `in:trash`, `in:spam` | Emails in that place. Gmail's help lists only the three rows above, and its API guide uses `in:sent` | `in:sent after:2014/01/01` |
| `is:` | Status: `important`, `starred`, `unread`, `read`, `muted` | `is:unread` |
| `has:yellow-star` and the other star names | Emails with that star, when the mailbox uses more than one | `has:yellow-star OR has:purple-question` |

## Combining

| Operator | Meaning | Example |
| --- | --- | --- |
| A space, or `AND` | Both | `from:amy AND to:david` |
| `OR`, or `{ }` | Either | `from:amy OR from:david`, `{from:amy from:david}` |
| `-` | Not | `dinner -movie` |
| `( )` | Groups terms | `subject:(dinner movie)` |

Numbers split on a space or a dash and keep a dot, so `01.2047-100` is read as two numbers, `01.2047` and `100`.
