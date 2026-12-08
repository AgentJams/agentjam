# Harmless markers and how to read them

A marker is a value that does nothing, is easy to find again, and comes back looking different depending on how the application handled it.

## The marker

Use a short random word that appears nowhere else, such as `sectest` followed by a few random letters and digits, and around it the handful of characters that markup gives meaning to: an angle bracket pair, a double quote, a single quote and an ampersand. It contains no tag, no script and no instruction. All it can do is show whether those characters were encoded.

Generate a fresh random part for each input, so that a marker found later can be traced to where it was sent.

## Where it lands decides what matters

Find the marker in the raw response body (`assess.text(answer)`), not in what a browser renders. Then look at what surrounds it.

| It lands in | Correct handling | A finding when |
| --- | --- | --- |
| Text between tags | Angle brackets and ampersand become entities | The angle brackets come back as themselves |
| A quoted attribute value | The quote character that delimits the attribute becomes an entity | That quote comes back as itself, so the value could end early |
| An unquoted attribute value | Hardly any encoding is safe here | Reflection here at all is worth reporting |
| A script block, inside a string | The quote, the backslash and the closing-tag sequence are escaped for script, not for HTML | The delimiting quote comes back as itself, or HTML entities were used, which script doesn't read |
| A URL in an attribute | The value is percent-encoded, and the scheme is fixed by the application | The value can set the scheme of a link or a resource |
| A JSON response | The value is a properly escaped JSON string, served as `application/json` | The content type is `text/html`, so a browser would render it as a page |
| A response header | Line breaks are refused or removed | Out of what this sandbox can test |
| Nowhere | The value was dropped, stored for later, or used server-side | Look for it on the pages that show stored data, in the test account's own view only |

## Encoded is correct

When the marker comes back with its special characters replaced by the right encoding for where it landed, the application did its job. That is the most common result, and it is the one a scanner often reports as a finding anyway. Do not record it.

## From an unencoded marker to a finding

1. Confirm it in the raw response, with a second, different random marker.
2. Check the content type. Only a response a browser renders as a page matters.
3. Read the page's content security policy. One that forbids inline script reduces the consequence, and the finding says so.
4. Decide whether a harmless demonstration is needed. Usually the unencoded marker is the proof, and nothing more is sent. If a visible demonstration is wanted, the most a test does is cause a harmless alert in its own browser session, on a reflected input, never a stored one.
5. Record it with a script that sends the marker and prints thirty characters either side of where it landed.

## Markers for lookups

To see whether a value reaches a query, compare three read-only requests:

- the ordinary value
- the ordinary value followed by one single quote character
- the ordinary value followed by two single quote characters

A parameterized query treats all three as plain data: the second and third find nothing, or the same thing, and none of them errors. When the second causes an error or a different page and the third behaves like the first, the quote changed the query's structure. That pattern is the evidence. Print the three statuses and lengths. Send nothing further.

## Markers for templates

Send a small multiplication written in the brace syntaxes common template languages use, with two numbers whose product is distinctive. If the response contains the expression as typed, it was treated as data. If it contains the product, a template evaluated it. Print the excerpt, and send nothing further.

## Cleaning up

A marker stored on the test account's own data is removed, or replaced with an ordinary value, before the test ends. If it couldn't be removed, name it in `summary.md`.
