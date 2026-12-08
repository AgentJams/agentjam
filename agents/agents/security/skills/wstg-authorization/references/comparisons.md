# Reading an access-control comparison

Access control can't be seen in a single response. It shows as a difference between what two parties get from the same request, so every check in this area is a pair, and the hard part is reading the pair correctly.

## The pairs available with one account

| Pair | What it shows |
| --- | --- |
| Signed out against the test account | Whether the address needs a session at all |
| The account's own object against a neighbour's | Whether the object is checked against its owner |
| The account's own object against one that doesn't exist | What "not found" looks like here, which a refusal should resemble |
| A page against the API endpoint behind it | Whether the check lives on the server or only in the page |
| An ordinary function against one for a higher role | Whether functions are checked by role |

With one account the second pair is inferred, not seen. Say so in the finding and under coverage.

## The pair a second account adds

| Pair | What it shows |
| --- | --- |
| The first account against the second, at an address that holds the first's object | Whether the object is checked against its owner, directly |

`sec replay` makes this comparison and reads it the way the next section describes, with one difference: instead of looking for the owner's name in the response, it looks for a marker you chose from the owner's content. It reads the three answers like this.

| Owner | Other account | Signed out | Reading |
| --- | --- | --- | --- |
| Shown | Not shown | Not shown | The check is there |
| Shown | Shown | Not shown | The owner isn't checked. A finding |
| Shown | Shown | Shown | No session is needed at all, or the content is public. Not an access-control finding between users |
| Not shown | Any | Any | The comparison didn't work. The marker or the sign-in is wrong |

"Shown" means a 2xx answer whose body holds the marker. A marker that also appears on a page everyone sees, such as a product's name, makes every row read as public, so choose one only the owner's record carries.

## Reading the answers

For each pair, look at four things in order, and stop at the first that settles it.

1. **Status.** 401, 403 or a redirect to sign-in is a refusal. 404 is a refusal too when the object exists (many applications hide existence on purpose, which is good practice). 200 settles nothing by itself.
2. **Body.** Does it contain the object's data, or a sign-in page, an error page or an empty result served with a 200? Compare its length and its title with the refusal you already know.
3. **Whose data.** Is there a field that identifies the owner, such as a name, an email or a customer number, and is it different from the test account's? This is the proof.
4. **Whether it is meant to be private.** Is the same data shown on a page everyone can see? Then it is shared by design.

## Results and what they mean

| Neighbour's object returns | Meaning |
| --- | --- |
| A refusal, or the same answer as a non-existent object | The check is there. Nothing to record |
| The neighbour's data | The owner isn't checked. A finding |
| The test account's own data again | The identifier is ignored and the session decides. Correct, and nothing to record |
| A 200 with an empty or generic body | Usually a refusal dressed as success. Compare with the non-existent object before deciding |
| A 500 | An unhandled case. Possibly a finding under `ERRH`, but it proves nothing about access |

## Identifiers that can't be stepped

When identifiers are long random values, a neighbour can't be found by stepping.

- Look for a place where the application itself shows another party's identifier to the test account: a shared document, a public listing, a "sold by" link, a comment's author.
- Request the private address for that identifier.
- If no such identifier is available, the object check couldn't be exercised. State it as `partial`. Do not guess identifiers at volume.

Random identifiers are good practice, and they are a second layer. The absence of a check behind them is still a finding when it can be shown.

## Writes

The question "can one user change another's object?" must be answered without changing anyone else's object.

- Use two objects that both belong to the test account, A and B.
- Send the update for A to A's address, with B's identifier in the body, or the reverse, depending on what the request carries.
- If B changed, the server trusts the identifier the client sent over the one it authorized. That is the missing check, shown harmlessly.
- Put the changed value back, and say in the finding that the demonstration stayed within the test account's own data.

If the account has only one object of a kind and the instructions don't permit creating another, this wasn't testable. State it under coverage.
