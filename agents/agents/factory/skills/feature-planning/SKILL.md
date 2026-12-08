---
name: feature-planning
description: Planning a feature as a stack of pull requests. Cutting it into steps that each stand alone, writing acceptance rows a reviewer can judge from the diff, covering the cases that break, keeping scope to what was asked, and what belongs in open questions. Read before planning or re-planning a feature.
---

# Feature planning

A feature plan is a short list of steps, each a pull request stacked on the one before, and each with acceptance rows that say what must be true when it is done. The rows are what the work is held to: every pull request is built against its rows, and the finished stack is reviewed against all of them.

## Read the repository before planning

A plan that ignores how the repository already does things produces pull requests that get rewritten. Before cutting steps, find:

- Where the nearest existing feature lives, and how it is laid out. The new one should look like it.
- What the feature must touch: the model, the API, the interface, the migrations, the tests, the docs.
- What already exists that the request assumes is missing, or is missing that the request assumes exists.
- How the repository tests this kind of code, since each row will need a test of that kind.

Name real files and real patterns in the step descriptions. "Add a route beside the cart routes in the same style" tells the implementer more than "add an endpoint".

## Cut steps that stand alone

Each step is one pull request that leaves the repository working: it builds, its tests pass, and it could be merged and released without the steps after it.

| Good step | Why |
| --- | --- |
| Add the wishlist model and its migration | Complete on its own, and the steps after build on it |
| Add the wishlist API on top of the model | Testable through the API without any interface |
| Add the wishlist page | Uses the API that the step before finished |

| Poor step | Why |
| --- | --- |
| Add half the model's fields now, the rest later | Leaves a state nobody would release |
| Write all the tests | Tests belong in the step whose behaviour they check |
| Refactor the cart module | Not asked for. If the feature truly needs it, it is its own first step, with the reason given |
| Set up, scaffold, configure | Fold these into the first step that needs them |

Order the steps so each depends only on those before it: data first, then behaviour, then what users see. Split a step when a reviewer could reasonably accept one half and reject the other. Merge two when neither could be released without the other.

Stay within the number of steps you are given. When the feature needs more, make the steps larger instead of dropping behaviour, and say in the plan what was combined.

## Write rows a reviewer can judge

An acceptance row is one behaviour, stated so that someone reading only the diff and the tests can say met or unmet.

| Too vague to judge | A row |
| --- | --- |
| Wishlists work correctly | `POST /wishlist` with a product id adds the product to the signed-in shopper's wishlist and returns 201 |
| Handles errors gracefully | `POST /wishlist` with an unknown product id returns 404 and adds nothing |
| Good performance | Listing a wishlist of 500 products makes one database query |
| The code is clean | Leave it out. It isn't a behaviour |

- One behaviour a row. A row with "and also" in it is two rows.
- Observable from outside the code: a response, a stored record, a rendered element, a log line, an exit code.
- Exact where the request is exact. Copy names, limits and wording from the request, not from memory.
- Cover the cases that break, not only the one that works: the empty input, the duplicate, the missing permission, the second click, the record that isn't there. Ask which one case you would be most upset to see broken, and write its row.
- Say how it is shown when that isn't obvious: "covered by a test" or "visible in the migration".

Three to six rows a step is usual. A step with one row is probably too small, or its row too broad. A step with a dozen is probably two steps.

## Keep to what was asked

Plan the feature in the request. Improvements you notice on the way go in the open questions, or nowhere. Each extra thing in a plan is a thing that can be built wrong, and a reason for a reviewer to say no.

The same holds in reverse: every part of the request appears in some step's rows. Read the request once more with the rows beside it, and add a row for anything it asks that no row holds.

## Open questions

An open question is a decision the request leaves to someone, where a wrong guess would be costly to undo. State the question, the choice the plan makes for now, and what changes if the answer is the other one. "Whether a shopper can have more than one wishlist. The plan assumes one, which the model's unique index enforces" lets the requester correct it in a sentence.

Don't use open questions to avoid deciding small things. If either choice is fine, choose and move on.

## Planning again after a step

When a step is built and you are asked to plan the rest, read what was built, not what was planned. The plan was written before the code existed, and the code is the truth now.

- Drop from the remaining steps anything the built steps already did.
- Fix descriptions that name files, functions or routes the built steps named differently.
- Add a row for anything a built step left undone that the request needs.
- Keep the remaining steps' intent. Planning again is a correction, not a new design.
- When the remaining plan still holds, return it unchanged. That is a good outcome.
