# A finding, field by field

One worked example, then the mistakes that most often make a finding unusable.

## Worked example

```
sec finding add \
  --title "Order details are returned to any signed-in customer" \
  --category ATHZ \
  --url "https://shop.example.com/account/orders/1042" \
  --cvss "CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N" \
  --cwe 639 \
  --summary "The order page checks that a customer is signed in but not that the order is theirs. Changing the number in the address shows another customer's name, delivery address and items." \
  --step "Sign in as the test account" \
  --step "Open /account/orders, and note the number of one of the account's own orders" \
  --step "Open /account/orders/<a number just below it>" \
  --step "The page shows an order placed by a different customer" \
  --evidence "As the test account, GET /account/orders/1042 answers 200 and the customer name on the page isn't the test account's. Signed out, the same address answers 302 to /login." \
  --fix "Look the order up by both its number and the signed-in customer, and answer 404 when it isn't theirs. The same check belongs on every address that takes an order number." \
  --repro orders.py
```

## Title

- Names the behaviour and the place. A reader should be able to tell two findings apart from their titles alone.
- No severity words ("critical flaw in…"). The score carries that.
- One weakness per finding. The same weakness on five addresses is one finding that lists them in its summary. Two different weaknesses on one page are two findings.

## Summary

- Says what the website does, what it should do, and the consequence, in that order.
- States the precondition: signed out, any signed-in account, or a particular role.
- Names what was not explored: "Only one other order was read. How many are reachable wasn't tested."
- Common mistakes: restating the title, describing the class of weakness in general terms, or claiming a consequence that wasn't shown.

## Steps

- Start from a state the reader can reach: signed out, or signed in as an ordinary account.
- One action per step, with the exact address, field and value. The value is a harmless one.
- The last step says what the reader sees that shows the weakness.
- Never include the test account's password. "Sign in as the test account" is enough.

## Evidence

- One or two sentences that match the script's printed output.
- Includes the control: what the same request returns when the weakness isn't in play.
- Private data is masked. Tokens and session identifiers are described, never quoted.

## Fix

- Describes the correct behaviour as seen from outside, since a black-box test hasn't seen the code.
- Points at the general control when the weakness is one instance of a pattern: "the same check belongs on every address that takes an order number".
- Avoids naming a library or a line of code you haven't seen.
- For a missing header or attribute, gives the header and a value that would be acceptable.

## Weakness identifier

`--cwe` takes the number of the Common Weakness Enumeration entry that best describes the root cause, when you know it. It is optional. A wrong one is worse than none.
