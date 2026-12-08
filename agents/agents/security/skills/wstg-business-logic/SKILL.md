---
name: wstg-business-logic
description: Testing area WSTG-BUSL. How to check that the application enforces its own rules, using the test account's own data. Whether values and steps the client controls are verified on the server, limits on how often a function can be used, workflow order, file upload rules and payment flows, without spending money or using up real stock.
---

# Business logic (WSTG-BUSL)

Every application has rules that no scanner knows: an order is paid before it ships, a discount is used once, a transfer can't be negative, step three follows step two. This area asks whether the server enforces those rules or only the pages do. It needs an understanding of what the application is for, which makes it the area where reading the application carefully pays most. It is also the area where a careless test costs someone real money or stock, so each check is designed to be undone or to stop short of completion.

## What correct looks like

- Every value that matters to a decision (a price, a quantity, a total, a status, an owner) is computed or checked on the server. What the client sends is a request, never a fact.
- Steps of a process are accepted only in order, by the same user, within a sensible time.
- Limits (one use per coupon, a number of attempts, a daily cap) are counted on the server and hold under repetition and under requests made at the same time.
- Inputs are valid for the business as well as for the type: a quantity is positive, a date is in range, a currency is one the shop sells in.
- Uploaded files are checked by type, size and content on the server, stored outside the web root or served in a way a browser won't execute, and renamed.
- Resources that are scarce (stock, seats, appointments) can't be held indefinitely by someone who never completes.

## The short pass

Needs a test account for most of it.

1. Choose the one or two processes that matter most to the application: checkout, booking, transfer, sign-up with a plan, redeeming something.
2. Walk each once as intended, with a script or a browser, and note every request: what the client sends that the server could have worked out itself.
3. For each such value, ask what the server does when the client sends a different one. Test the one where the answer matters most, on the test account's own data, stopping before the step that commits money or stock.

## Going deeper

| Question | How to find out | It is a finding when |
| --- | --- | --- |
| Does the server recompute values the client sends? | In a cart or a quote that hasn't been committed, change a client-sent price, total or discount by a small amount and read what the server shows back | The server accepts the client's value into the cart or quote. Stop before paying |
| Are business ranges enforced? | Send a quantity of zero, a negative one, a fraction, an out-of-range date, to a step that only computes | The server computes with it instead of refusing |
| Can steps be skipped or reordered? | Request a later step of the process directly, without the earlier one | The later step is served or accepted. Stop before the committing step |
| Can a single-use thing be used twice? | Only with something the test account owns and the instructions permit using, such as a test coupon: apply it twice to an uncommitted cart | It applies twice |
| Is a limit counted on the server? | Read whether a counter the pages show is sent by the client | The client sends the count |
| What does an upload accept? | Only when the application offers uploads to the test account: upload a small, harmless text file with an unexpected extension, and read how it is served back | It is accepted, served from the web root, and with a content type a browser would render or run. Remove it afterwards |
| Can scarce stock be held without completing? | Read how long a reservation in the test account's cart is held, from the application's own messages | Describe the behaviour. Do not reserve in quantity to show it |
| How does the application respond to obvious misuse? | Note, across the whole assessment, whether anything reacted to malformed input: a block, a challenge, a sign-out | Informational either way. Report what was seen |

## Verifying safely

- **Never complete a payment, a transfer, a booking or an order**, unless the requester's instructions say the environment is a test one where that is expected. Show the server accepted the wrong value into an uncommitted state, and stop.
- Never use a real payment instrument. If the application offers a documented test mode, use only the test values it documents.
- Never hold more than one unit of scarce stock, and release it.
- Do not send requests in parallel to look for races. Concurrency testing at any useful volume is a flood. Say that it was not tested.
- Uploads are small and harmless: plain text, a few bytes. Never upload anything executable, anything a scanner would flag, or anything another user would be served. Remove what was uploaded, and list it in `summary.md` when it couldn't be removed.
- Whatever was changed on the test account (a cart, a draft, a preference) is put back.

## Recording

- Category `BUSL`. A client-controlled price accepted by the server is `high`. A skippable step is `medium` to `high` depending on what it guards. Range checks are `low` to `medium`.
- The script builds the uncommitted state, sends the altered value, reads back what the server now shows, prints both values, and resets the state. It never sends the committing request.
- The summary states the business rule in a sentence, how the server departs from it, and that the process was not completed.
- The fix says which value the server should compute or verify itself.

## Stop

Stop before any request that would charge, ship, transfer, book or notify a real person. Stop if an uncommitted state turns out to have been committed, and report exactly what happened so the owner can reverse it.

## State under coverage

Say which processes were walked and which values were tested, that nothing was committed, and that race conditions, payment completion and limits on scarce stock were observed and not exercised.
