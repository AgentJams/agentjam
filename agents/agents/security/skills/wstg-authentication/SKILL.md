---
name: wstg-authentication
description: Testing area WSTG-ATHN. How to check that the application's sign-in holds without guessing anyone's password. Transport of credentials, whether pages can be reached without signing in, lockout and rate limiting, password and recovery rules, remembered sessions, cached private pages, and multi-factor steps.
---

# Authentication (WSTG-ATHN)

This area asks whether the application really knows who it is talking to. It is tested with the test account alone and with a few deliberate wrong attempts. Nothing here involves guessing a real user's credentials.

## What correct looks like

- Credentials travel only over HTTPS, in a request body, never in an address.
- Every page and endpoint that needs a signed-in user refuses a request without a valid session, however the request is made.
- Repeated failed attempts are slowed or stopped, without telling the caller whether the account exists.
- Passwords of reasonable length are accepted, including long ones and any printable character, and the weakest and most common ones are refused.
- Recovery proves control of the account through a single-use, short-lived token sent out of band, and tells the account's owner it happened.
- Changing a password or an email address asks for the current password again.
- A "remember me" choice is a separate long-lived token, never the password kept in the browser.
- Private pages aren't kept in the browser's cache after sign-out.
- Where a second factor is offered, it can't be skipped by going straight to the page after it.

## The short pass

1. Read the sign-in form in `map.json`: its action is HTTPS, its method is POST, its password field has type `password`.
2. Signed out, request three or four pages that should need a session (found from the signed-in map or from the application's own links). Each should redirect to sign-in or answer 401 or 403.
3. With a test account: sign in once with a script, confirm the session works, sign out.
4. Send five wrong passwords for the test account, slowly, then the right one. Note whether anything changed: a delay, a lockout message, a CAPTCHA.

## Going deeper

| Question | How to find out | It is a finding when |
| --- | --- | --- |
| Can a protected page be reached without a session? | Signed out, request each protected page and each API endpoint the signed-in pages call, directly | The content, not just a 200, comes back. Compare with the signed-in answer |
| Does the check hold for other methods and forms of the path? | For one protected endpoint, try HEAD, and the path variants in `wstg-configuration-and-deployment` | A variant returns what the plain request refused |
| Is there any limit on attempts? | The five wrong passwords of the short pass, against the test account only | No delay, lockout or challenge appears, and the sixth attempt is processed as fast as the first. Say that only five were sent |
| Does lockout itself cause harm? | Read the lockout message. Do not test it on any account but the test account | The account locks permanently on few attempts with no recovery, which lets anyone lock a user out. Informational to low |
| What passwords does the application accept? | With a test account and only if the instructions allow changing its password: read the stated policy. Otherwise read the policy text and the form's attributes | The stated policy forbids long passwords or common characters, or the form truncates input. Changing the test account's password is a last resort, and it is changed back |
| Is the recovery flow sound? | Request recovery for the test account once. Read the page's answer, not the inbox | The page reveals the token, the answer differs for unknown accounts, or the address includes anything guessable |
| Are private pages cached? | Read `Cache-Control` on signed-in pages | Private pages lack `no-store`. Record under `CONF` or here, once |
| Can the second factor be skipped? | After the password step, request a signed-in page directly | The page is served before the second step is done |
| Are default credentials in use? | Not tested. Trying default or common passwords against any account is guessing | Never a finding from this assessment. Note that it wasn't tested |

## Verifying safely

- Wrong attempts go only against the test account, at most five in a row, a few seconds apart. If the account locks, stop, say so in `summary.md`, and continue signed out.
- Never try passwords against any other account, including ones the application's pages name.
- Never request recovery for anyone but the test account, and never more than twice.
- The password is read from `assess.account()` inside each script. It never appears in a script's text, its output, a finding or the summary.
- Do not change the test account's password or email unless the instructions say the flow is to be tested, and restore them afterwards.

## Recording

- Category `ATHN`. A protected page served without a session is `high` or above. No limit on attempts is `medium`. Policy weaknesses are `low`.
- A script for a page reachable without a session requests it with no cookie, and prints the status and a short excerpt that only a signed-in user should see. `wstg-authorization/starters/access.py` is a starting point.
- A script for "no limit on attempts" would need to send wrong passwords each time it runs. Keep it to five, and say in the finding that re-running it sends five failed sign-ins to the test account.

## Stop

Stop when the test account locks, when a recovery or verification message would go to anyone else, or when a page shows another user's session or data.

## State under coverage

Say whether a test account was given, which protected pages were tried signed out, how many wrong attempts were sent, and which of recovery, password change, remembered sessions and multi-factor the application has and whether each was tested. Federated sign-in through another provider is outside the scope, since the provider is another origin.
