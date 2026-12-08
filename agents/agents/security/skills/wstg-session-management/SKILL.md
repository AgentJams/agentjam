---
name: wstg-session-management
description: Testing area WSTG-SESS. How to check that a signed-in session is created, protected and ended properly, using only the test account's own session. Cookie attributes, renewal of the session at sign-in, sign-out and timeouts, where session values are exposed, and protection against cross-site request forgery.
---

# Session management (WSTG-SESS)

After sign-in, the session token is the user. This area asks how that token is made, where it travels, how long it lives and whether a request that carries it really came from the user. Every check uses the test account's own session. No one else's session is ever sought, guessed or used.

## What correct looks like

- The token is generated on the server by a cryptographically secure generator, is long enough not to be guessed, and carries no meaning.
- It travels only in a cookie marked `Secure` and `HttpOnly`, with a `SameSite` attribute, scoped to the host. The `__Host-` name prefix enforces most of that in the browser.
- A new token is issued at sign-in and at any change of privilege. A token that existed before sign-in is never promoted to a signed-in one.
- Sign-out ends the session on the server. The old token no longer works anywhere.
- Sessions end after a period of inactivity and after an absolute lifetime, both chosen for how sensitive the application is.
- A state-changing request is accepted only when it carries proof that the application's own page made it: a token tied to the session, or headers a cross-site page can't set.
- Tokens never appear in addresses, in logs shown to users, or in page content.

`references/cookies.md` covers each cookie attribute and how to read a `Set-Cookie` header.

## The short pass

1. `sec check cookies` reads every `Set-Cookie` the mapped pages sent and writes which attributes are missing.
2. With a test account, a script that:
   - requests the sign-in page and notes any cookie set before signing in
   - signs in, and compares the session cookie's value before and after
   - requests a signed-in page with the session, to confirm it works
   - signs out, then requests the same page again with the old cookie
3. Read one state-changing form the signed-in pages offer: does it carry a hidden token, and what `SameSite` value does the session cookie have?

Without a test account, step 1 and the pre-sign-in half of step 2 are what can be done. State the category as `partial`.

## Going deeper

| Question | How to find out | It is a finding when |
| --- | --- | --- |
| Is the session renewed at sign-in? | Compare the cookie's value before and after signing in | The value is unchanged, so a token known before sign-in becomes a signed-in one |
| Does sign-out end the session on the server? | Replay the old cookie after sign-out, as in the short pass | The signed-in page is still served |
| Does the session expire? | Read the cookie's `Expires` or `Max-Age`, and any stated timeout. Waiting out an idle timeout is rarely affordable within the budget | The cookie is set to live for months on an application handling sensitive data. Say that the server-side timeout was not waited out |
| Is the token exposed? | Search the mapped pages, scripts and addresses for the cookie's value. Read the script that handles sign-in for where it stores tokens | The token is in an address, in page content, or kept in browser storage that any script on the page can read |
| Does the token look generated? | Sign in three times and compare the values' length and character set by eye | Values are short, share a long common part, or contain readable data such as a user id or a timestamp. Do not attempt to predict or forge one |
| Is a state-changing request tied to the page that made it? | For one harmless update on the test account's own data, send it with the anti-forgery token removed, and again with an `Origin` header naming another site | The change is made in both cases, and the session cookie would be sent cross-site (`SameSite=None`, or no attribute with a method the default doesn't cover) |
| Are self-contained tokens validated? | When the session is a signed token, read its header and claims by decoding them: the algorithm named, the expiry | It names no algorithm or has no expiry. Do not alter and resubmit a token: describe what its content shows |
| Can state be changed by GET? | Look in `map.json` for links that perform actions | A link changes state when merely visited. Record the link and do not follow others like it |

## Verifying safely

- Only the test account's own session is ever used. A token found anywhere else is recorded by where it was and never sent.
- The forgery check changes something. Choose the most harmless change the application offers on the test account's own data, such as a display preference, and put it back.
- Sign in sparingly. Each sign-in may notify the account's owner, and many in a row can trip a lockout.
- Session tokens aren't copied into findings, scripts or the summary. Describe them by length, where they were set and which attributes they had.

## Recording

- Category `SESS`. A session that survives sign-out, or one not renewed at sign-in, is `medium`. A missing anti-forgery protection on a sensitive action is `medium` to `high`. A missing cookie attribute is `low`.
- The sign-out script signs in, signs out, replays the cookie and exits 0 while the signed-in page is still served. It prints statuses and whether a signed-in marker is present, never the cookie's value.
- For a missing attribute, the script reads `Set-Cookie` from the sign-in answer and prints the attribute names only.

## Stop

Stop if a response ever contains a session that isn't the test account's, or another user's data appears while testing sessions. Record where, and do not use it.

## State under coverage

Say whether a test account was available, which of renewal, sign-out, attributes and forgery protection were checked, that server-side timeouts were read from the cookie and not waited out, and that token randomness was only looked at by eye.
