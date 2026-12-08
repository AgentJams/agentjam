# A request worked into rows

## The request

> Let users export their invoices as CSV.

## What the repository settled

- Invoices are listed by `GET /invoices`, which pages 50 at a time and filters by `status` and a date range. An export that ignored the filters would surprise the person who set them.
- The list is scoped to the caller's account by a shared query helper. The export must use it too.
- Amounts are stored in cents with a currency code. The existing PDF prints them as decimal numbers.
- Nothing in the code or the issue says which columns the file should hold.

## The rows

```bash
dev ledger add "GET /invoices/export answers 200 with a text/csv body whose first line is the header row"
dev ledger add "The export holds one line per invoice of the caller's account and none from another account"
dev ledger add "The export honors the status and date filters of GET /invoices"
dev ledger add "An account with no matching invoices gets the header row alone"
dev ledger add "A field holding a comma, a quote or a line break is quoted so the file still parses"
dev ledger add "A cell starting with =, +, - or @ is written so a spreadsheet does not run it as a formula"
dev ledger add "A caller who is not signed in gets 401 and no body"
dev ledger add "GET /invoices answers as it did before the change"
```

Each row names a condition and a result, and none names a file or a function. "Export works" and "handle errors" would not be rows: nothing can show them met.

## The question

The columns are the requester's call, and guessing them wrong means redoing the work, so it is worth a question:

```json
{
  "question": "Which columns should the invoice CSV hold? The invoice list page shows number, customer, issue date, status and total. Option A: exactly those five, which matches what users see (recommended). Option B: those plus due date, currency and tax, which suits accounting imports but shows fields the page hides.",
  "context": ""
}
```

Whether to stream the response, what to name the handler and how to test it are not questions for the requester: the repository's conventions answer them.
