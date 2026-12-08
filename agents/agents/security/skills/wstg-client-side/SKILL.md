---
name: wstg-client-side
description: Testing area WSTG-CLNT. How to check what the application does in the visitor's browser. Script that builds pages from addresses and messages, cross-origin resource sharing, framing, client-side redirects, what is kept in browser storage, third-party script, links that open new windows, and WebSocket origins.
---

# Client-side testing (WSTG-CLNT)

Some weaknesses live entirely in the code the application sends to the browser, and never show in a server response. This area reads that code and watches it run, in the sandbox's own browser, against the origin under test. Nothing here acts on any visitor but the sandbox's own browser session.

## What correct looks like

- Script that puts data into the page uses interfaces that treat it as text, and never ones that parse it as markup or run it as code, when the data comes from an address, a message, storage or a response a user can influence.
- Cross-origin resource sharing answers with a specific origin from an allowlist the server holds. It never echoes whatever origin asked, and never allows credentials to an origin it doesn't trust.
- Pages with actions on them forbid being framed by other sites.
- Redirects performed by script go only to destinations the application chose.
- Session tokens and other secrets aren't kept in browser storage that any script on the page can read.
- Script and styles from other origins are loaded with an integrity hash, or not at all. The fewer, the better.
- Messages received from other windows are checked for their origin before being acted on, and messages sent name the origin they are for.
- Links that open a new window to another site don't give it a handle to the page that opened it.
- A WebSocket endpoint checks the `Origin` of the handshake and authenticates the connection.

## The short pass

1. `sec check cors` sends each mapped page one GET with an `Origin` header naming an origin that can't exist, and reports how the page answered. `sec check cors --url <address>` asks one API endpoint the same question.
2. `sec check headers` reports framing protection and the content security policy (see `wstg-configuration-and-deployment`).
3. Read the scripts the pages load for the patterns in `references/reading-scripts.md`: where data comes from that a visitor can set, and where it ends up.
4. With a browser script (`assessment-workflow/starters/browser.py`), open the main pages and list what is in local and session storage and which third-party origins the page tried to load from. The proxy refuses those loads, and `sec traffic --refused` lists them.

## Going deeper

| Question | How to find out | It is a finding when |
| --- | --- | --- |
| Does script build the page from the address? | Open a page in the sandbox's browser with a harmless marker (see `wstg-injection/references/markers.md`) in the query string or fragment, and read the resulting document for it | The marker's angle brackets are part of the document's structure, not its text |
| Is CORS too open? | `sec check cors`, then confirm one endpoint by hand: send an `Origin` and read `Access-Control-Allow-Origin` and `Access-Control-Allow-Credentials` | The origin that was sent is echoed back together with credentials allowed, on an endpoint that returns private data. A wildcard without credentials on public data isn't a finding |
| Can pages be framed? | The headers check | A page with signed-in actions has neither `frame-ancestors` nor `X-Frame-Options` |
| Does script redirect to a destination from the address? | Read the scripts for navigation that takes its target from a parameter. Open the page with a reserved example domain as the target and read where the browser tried to go. The proxy refuses the navigation | The browser attempted the other origin. The refused request in the audit trail is the evidence |
| What is in browser storage? | The browser script, signed in as the test account | A session token, a password or personal data is in local storage. Describe it, never print the value |
| Is third-party script pinned? | Read the pages' script and link tags | Script from another origin is loaded without an integrity attribute. Low, unless the page handles credentials or payments |
| Are window messages checked? | Read the scripts' message handlers for an origin check, and their senders for the target origin they name | A handler acts on any sender's message, or a sender posts sensitive data to any origin |
| Do new-window links leak the opener? | Read the pages' links to other sites that open a new window | Old browsers only. Informational |
| Does the WebSocket endpoint check origin? | Read the handshake the page makes. A handshake with a different `Origin` can be sent once | The connection is accepted from an origin that isn't the application's, and carries the user's data |

## Verifying safely

- Run script only in the sandbox's own browser, and only what the application's pages already run. The marker shows whether input becomes markup. Nothing that would act on a visitor is ever built or stored.
- CORS is checked from the response headers. The proxy can't reach another origin, and none is needed: what a browser would allow follows from the headers.
- Framing is checked from headers. There is no need to build a framing page.
- Third-party loads are refused by the proxy, so pages may look incomplete in the sandbox's browser. That is expected. Do not try to work around it, and note when it kept part of a page from being tested.
- Browser storage and cookies are described by name and kind of content, never by value.

## Recording

- Category `CLNT`. Markup built from the address is `medium`. CORS that echoes any origin with credentials on private data is `high`. Missing framing protection is `low` to `medium`. Storage of tokens is `low` to `medium`.
- A script for a header-based finding uses `assess.fetch` and prints the headers. A script for a finding that only shows in a browser starts from the browser starter, prints the excerpt of the document or the list of storage keys, and exits 0 while it is still so.
- The fix names the safe interface or the header value to use.

## Stop

Stop if the browser shows another user's data, or if a page's script tries to do something on the sandbox's behalf that the test didn't ask for. Record what the page did.

## State under coverage

Say which pages' scripts were read, whether the browser was used, which of CORS, framing, storage, redirects and messaging were checked, and that third-party script itself is out of scope and its loads were refused.
