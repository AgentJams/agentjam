---
name: spec-from-request
description: Turn a loosely worded request into acceptance rows a test or a command can show, settle what the repository can answer, and ask the requester only the decisions that are theirs. Use at the start of a task whose request leaves behavior, scope or edge cases open.
---

# Spec From Request

## Workflow

Before editing, work the request into rows like this:
1. Read `/home/user/task/request.md`, what came with it under `/home/user/task/attachments/`, and the rows already in the ledger with `dev ledger list`. Rows already there are the requester's, so keep them as they are.
2. Restate the request in one sentence: who does what, and what they see afterwards. If you can't, that gap is your first open point.
3. Walk the request as a tree of decisions. For each behavior, settle what triggers it, what the result is, what happens with empty, repeated, oversized, unauthorized and failing input, and what must stay as it is. Settle a decision before the ones that depend on it.
4. For every open point, look before you ask. The code, its tests, the docs, the issue and the attachments settle most of them. Note what you found and where.
5. Write each settled behavior as one row with `dev ledger add "..."`.
6. What's left are decisions only the requester can make. If one would change what you build, ask it. If none would, go on with the safest reading and name it in your summary.

## Acceptance rows

A row is good when it:
- States one behavior someone outside the code can observe, such as "POST /orders with an empty cart answers 422 and creates no order", and not a chore such as "validate the cart".
- Names the condition and the result, in the words the repository already uses for its things.
- Can be shown met or unmet by a test or a command, with no judgment call. Replace "fast", "robust" and "user friendly" with a number or something you can see.
- Says nothing about how. File names, function names and libraries change as the work goes on, and the row should still hold.
- Covers one thing. Split a row whose result has an "and" in it.

Write rows for the main path, for each edge and error case the request or the code makes likely, and for what must not change, such as an existing response's shape or the rows a migration touches. Leave what's out of scope out of the ledger, and say in your summary that you left it out.

## When the task only plans

A task that delivers a plan keeps its rows in the plan: each step lists the rows that show it done, written by the rules above, and nothing is added to the ledger. The decisions that are the requester's go in the plan's open questions, each with the answer you recommend, so the plan is usable before they answer.

## Questions

Ask through `/home/user/question.json`, in the shape the task's Questions section gives, and only when the answer changes what you build:
- Ask one decision per question. When several are open, ask the one the others depend on.
- Write it for someone who hasn't read the code: the situation in a sentence or two, then the choice.
- Offer the options you see, each with what it leads to, and say which you recommend and why.
- Never ask what a look at the repository answers, and never ask for credentials.

`references/examples.md` works one request into rows and a question.
