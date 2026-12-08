---
name: wstg-error-handling
description: Testing area WSTG-ERRH. How to check what the application reveals when something goes wrong. Reading error pages and API error answers for stack traces, queries, file paths and versions, using a few ordinary malformed requests and never by trying to make the application fail hard.
---

# Error handling (WSTG-ERRH)

An application under test will see input it didn't expect. This area asks what it does then: whether it fails closed, and whether its error tells a visitor only that something went wrong or hands them a description of its insides. The checks are few and cheap, and they often produce the leads other areas follow.

## What correct looks like

- Every unexpected condition is caught by one handler that returns a generic message, an appropriate status, and at most an incident identifier the user can quote to support.
- The details (the exception, the query, the path, the stack) go to the server's log and nowhere else.
- An error in a security check ends in refusal. A failed lookup of permissions never falls through to "allowed".
- The error answer has the same shape whatever went wrong, so it can't be used to tell cases apart.
- Statuses are used accurately: 4xx for what the caller got wrong, 5xx only for what the server couldn't do, with no content that describes the failure.

## The short pass

Six to ten requests, all read-only:

1. A path that doesn't exist. Read the 404 page.
2. An existing page with a parameter of the wrong type: text where a number belongs, an empty value, a very long but reasonable one of a few hundred characters.
3. An API endpoint with a body that isn't valid JSON, and with a wrong `Content-Type`.
4. A protected page requested signed out. Read what the refusal says.
5. An unsupported method the proxy still forwards, such as a POST to a page that only reads.

Read each answer for the signs below. `sec check content` already flags stack traces and common error signatures in the mapped pages.

## What to look for in an error

| Sign | Why it matters |
| --- | --- |
| A stack trace, or an exception's class name | Names the framework, its version, and the code path |
| A fragment of a query, or a database's own error text | Shows input reached the query, which is a lead for `wstg-injection`, and names the database |
| A file path on the server | Shows the layout of the deployment, and sometimes the account it runs under |
| An internal hostname or address | Maps the network behind the application |
| A debug page with variables, settings or a console | Often holds secrets, and means debug mode is on in production |
| Exact version numbers | Lets anyone look up what that version is known to be vulnerable to |
| Different errors for "doesn't exist" and "not yours" | Lets a caller map which objects exist. A lead for `wstg-authorization` |

A generic "Something went wrong" page with an incident number is the correct result and isn't a finding.

## Going deeper

| Question | How to find out | It is a finding when |
| --- | --- | --- |
| Do all parts of the application handle errors the same way? | Repeat the short pass on one page of each distinct part: the main site, the API, the account area, any older-looking section | One part answers with details where the others are generic |
| Does the error page reflect input? | Read the 404 and validation errors for the path or value sent | The value comes back unencoded. Record under `INJT` |
| Does an error in a check fail open? | Only observe. If a malformed session or parameter on a protected page ever returns the protected content, that is the finding | The content is served. Do not hunt for this with volume |
| Do errors differ for existing and non-existing objects? | Compare the answer for one of the test account's objects, a non-existent one, and a neighbour's | The three are distinguishable in a way that reveals existence. Low on its own |

## Verifying safely

- The aim is to see how the application reports an ordinary mistake. It is never to exhaust, crash or hang it. Send no oversized bodies, no deeply nested structures, no input built to consume time or memory.
- One malformed request per kind per page. If an answer is a 500, repeat it once to confirm, and stop.
- If a debug page or console appears, read no further than what proves it is one. Do not use a console, and do not copy settings or secrets from it: note that they were visible, and which kinds.
- A run of 5xx answers means stop, as in `rules-of-engagement`.

## Recording

- Category `ERRH`. A version or path disclosure is `low` or `informational`. A stack trace with a query, or a debug page, is `medium`. A debug console or visible secrets is `high`, with a summary saying nothing on it was used.
- The script sends the one request and looks for a short, fixed signature of the disclosure (the exception's class name, the word that opens the trace), printing a line or two around it, never the whole page.
- The fix asks for one global handler with a generic answer, details to the log only, and debug mode off in production.

## State under coverage

Say which kinds of malformed request were sent and to which parts of the application, and that resilience under load or under hostile input was not tested, by rule.
