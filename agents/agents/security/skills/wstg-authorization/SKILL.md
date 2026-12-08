---
name: wstg-authorization
description: Testing area WSTG-ATHZ. How to check that the application only lets each user reach what is theirs, using a signed-out session and the test account, or two test accounts compared with sec replay. Object references, function-level access, privilege boundaries, path handling in file parameters, and delegated authorization, proved by reading a single record once.
---

# Authorization (WSTG-ATHZ)

This area asks whether, once the application knows who someone is, it holds them to what they are allowed to see and do. Broken access control is the most common serious weakness in web applications and the one a scanner is least able to find, so it usually deserves the most time. It is also the area where a test most easily touches other people's data, so every check here is a comparison and every proof is one record, read once.

## What correct looks like

- Every request is checked on the server for whether this user may perform this function on this object. The check doesn't depend on what the page shows or hides.
- Access is denied by default: a function or object nobody thought to protect is refused, not served.
- The check covers the fields too. A user who may read part of a record gets only that part, and one who may change part of it can't change the rest.
- Identifiers being hard to guess is not relied on. An unguessable identifier is good, and the check is still made.
- Files are served by an identifier the server maps to a location, never by a path the client supplies.

## The short pass

Needs a test account. Without one, do step 1 only and state the category as `partial`.

1. **Signed out against signed in.** For each address the signed-in map found, request it without a session. `starters/access.py` does this for one address and prints both answers.
2. **The account's own objects.** Find the addresses that carry an identifier of something the test account owns: an order, a document, a profile, a message.
3. **A neighbour.** For one such address, request an identifier next to the account's own (one below a number, for instance). Read whether the response holds data that isn't the test account's.
4. **A function above the account's role.** From the scripts and pages, list the functions meant for a higher role. Request each once, with a read-only method.

`references/comparisons.md` explains how to read each comparison and what to do when there is only one account.

## With two test accounts

When the requester gave a second account, the question "can one user read another's object?" is answered directly, and `sec replay` records the answer. Use it in place of step 3 for every kind of object the first account owns.

1. **Pick the address.** One address that returns something only the first account should see: one of its orders, its documents, its messages.
2. **Pick the marker.** A short piece of text in that response that only the owner's content holds and that isn't private, such as the order's reference. Never a name, an email, a token or anything else worth protecting, because the marker is kept in the script and the finding.
3. **Copy `starters/signin.py`** into the project and change its three constants to match the application's sign-in form. If signing in takes more than one form, rewrite its `headers(account)` function, which must return the headers that carry the account's session.
4. **Run the comparison**: `sec replay --as second --url <address> --marker <text> --signin signin.py`.

The command requests the address three times with GET, as the owner, as the other account and signed out, and prints each status and whether the marker was there. Nothing else from any response is printed or kept.

| It prints | Meaning | What happens |
| --- | --- | --- |
| Access control held | The owner is shown the content and the other account isn't | Nothing is recorded. Note the comparison under coverage |
| The other account is shown it | The owner isn't checked | A finding is recorded with its script, as `medium` unless `--severity` and `--cvss` say otherwise. Read it back with `sec finding show`, and correct the title and fix with `--title` and `--fix` when the defaults don't fit |
| It is shown signed out too | The address needs no session, which is a different finding, or the content is public by design | Nothing is recorded by the command. Decide which it is, and use `starters/access.py` for the first |
| The owner isn't shown it | The marker or the sign-in is wrong | Fix it and run it again |

To check the other direction, an object the second account owns, pass `--owner second --as first`. The comparison only reads, so it says nothing about whether one account can change the other's objects. That is still shown between two objects of one account, as below.

## Going deeper

| Question | How to find out | It is a finding when |
| --- | --- | --- |
| Can one user read another's object? | With two accounts, `sec replay` on each kind of object. With one, the neighbour test, with GET only | The response carries a different user's data. One field of one record proves it |
| Can one user change another's object? | Not by doing it. Check whether the update endpoint for the account's own object accepts an identifier in the body that differs from the one in the address, using two of the account's own objects | The server acts on the identifier in the body. Say that it was shown only between the account's own objects |
| Are administrative functions checked? | Request each with GET as the test account | The function's page or data is returned to an ordinary account |
| Do the API endpoints check what the pages check? | For each page that refuses, request the API endpoint that page's script would call | The endpoint answers where the page refused |
| Are fields over-shared? | Read the full JSON the account's own profile and objects return | Fields the page never shows and the user shouldn't have: other users' identifiers, internal flags, hashes. Record under `APIT` when it is an API |
| Can a file parameter leave its directory? | Where a parameter names a file, request a file the application itself links to through it, then the same name with a harmless redundant path segment added | The server resolves the changed path. Stop there. Never request a system file |
| Is delegated authorization (OAuth) handled soundly on the application's side? | Read the redirect address and the state parameter the application sends when it starts the flow. The provider is another origin and isn't tested | The application sends no state value, or accepts a callback without one |

## Verifying safely

- Read, don't write. Showing that another user's object can be changed would mean changing it. Show the missing check between two objects that both belong to the test account, and say so.
- One record, once. When a neighbour's record comes back, note one field that shows it isn't the test account's, mask it, and never request another.
- Step identifiers by one. Do not iterate over a range to see how many are reachable. The owner can work out the extent once they know the check is missing.
- Administrative functions are requested with GET only. Nothing is submitted to them.
- If an identifier you try turns out to belong to the test account after all, it proves nothing. Check before recording.

## Recording

- Category `ATHZ`. Reading another user's private data as an ordinary account is `medium` to `high`. Signed out, it is `high` or above. An administrative function reachable by an ordinary account is `high`.
- The script signs in (reading the account with `assess.account()`), finds one of the account's own identifiers, steps to its neighbour, and prints the status with one masked field. It also prints the signed-out answer for the same address as the control.
- A finding from `sec replay` already has its script, which signs in as both accounts from the account file and holds neither password.
- The summary says exactly what was read and what was not explored.
- The fix states the check that is missing ("look the order up by its number and the signed-in customer") and that it belongs on every address taking that kind of identifier.

## Stop

Stop at the first record that isn't the test account's. Stop at the first administrative page that is served. Do not use either to go further.

## State under coverage

Say which kinds of object and which functions were compared, and that nothing was changed on another user's data. With one account, say that access between two ordinary users was inferred from neighbouring identifiers. With two, say which addresses were compared across them and in which direction.
