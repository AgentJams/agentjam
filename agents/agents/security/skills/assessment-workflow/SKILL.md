---
name: assessment-workflow
description: How an authorized assessment runs from the first request to the finished report. Reading the scope, mapping the application, choosing which testing areas to spend time on, verifying a lead until it is a finding, recording it with a script, stating coverage, and finishing on time. Read first.
---

# Assessment workflow

An assessment answers two questions for the owner who asked for it: what is wrong with the website that they can fix, and how much of it was looked at. Everything below serves one of those two. A direction from the requester narrows where you look. It never widens what `rules-of-engagement` permits.

## 1. Know the boundary before the first request

- Run `sec scope`. It prints the one origin under test, the methods the proxy forwards, and the request rate. Everything else is refused before it leaves the sandbox.
- Read `rules-of-engagement` once, in full. It says what a test may do to the website and when to stop.
- Read the task: the requester's instructions, whether a test account was given, and, for a test started by a merged pull request, what changed. The instructions decide where the time goes.

## 2. Map before testing

- `sec map` reads the application with GET requests and writes `map.json`: its pages, forms, endpoints and the links to other origins it noted and did not follow. Add `--start` with a page of the area the instructions name when the home page doesn't link to it.
- `sec check` reads the answers to those pages and writes `checks.json`: what the headers, cookies, CORS answers, TLS configuration and page content say. `sec check scan` adds a passive scanner's reading of the same pages.
- Read both files. They are leads. An observation becomes a finding only once you have verified it yourself and can show it with a script (section 4).
- When a test account was given and the instructions need it, sign in once, with a script that reads the account from `assess.account()`, and map the signed-in area the same way.

## 3. Choose where the time goes

There are thirteen testing areas, one for each category of the OWASP Web Security Testing Guide, and a guide for each (`wstg-information-gathering` through `wstg-webassembly`). No assessment covers all of them in depth. Decide, from the instructions and the map, which three or four matter most for this application, and read those guides before testing them.

- A requester's instruction ("check that customers can't see each other's orders") names the area that gets the most time (`wstg-authorization`).
- A merged pull request names the pages and inputs to start from. Test what the change touches, then what it could have broken beside it.
- Without either, spend the time where the application handles identity, money or other people's data.
- Give the remaining areas the short pass their guide describes as the minimum, or state plainly that they weren't covered.

## 4. From a lead to a finding

A lead is anything that looks wrong. A finding is a weakness you have shown, that you can show again on demand, and that the owner can act on.

1. Reproduce the lead by hand with the smallest harmless request that shows it.
2. Rule out the ordinary explanations in `false-positives` before going further.
3. Write a small script that demonstrates it and exits 0 only while the weakness is still there. Start from `starters/repro.py`, or from `starters/browser.py` when the weakness only shows in a browser. `references/evidence.md` says what makes a script's output stand up.
4. Record it: `sec finding add` with a title, the category, the affected URL, a summary, numbered steps, the evidence, a suggested fix and the script. `reporting` covers how to word each field and how to score severity.

Record a finding as soon as it is shown. A finding kept in your head is lost if the time runs out.

## 5. State coverage honestly

For every one of the thirteen categories, say what happened with `sec coverage set <category> <status> --note "..."`. The statuses are `covered`, `partial`, `not-covered` and `not-applicable`. The note says what was tested, or why it wasn't: no test account, out of time, the proxy refused what the test needed, the application has no such feature.

Saying a category was not covered is a complete and acceptable answer. Leaving it unsaid is not, and the report can't be rendered until every category is stated.

## 6. Finish

1. Write `summary.md`: what was tested, how the website held up, the most important findings, and what couldn't be tested.
2. Run `sec report --check`. It lists what still keeps the report from being rendered.
3. Call `finish`. Every finding's script is run again, and a reviewer who sees only each finding, its script, the script's output and the proxy's record of its requests says whether it is real. A finding that no longer reproduces, or that the reviewer doesn't confirm, is left out of the report and listed as not confirmed.

## Working within the budget

- The end of every tool result says how much time and money is used. Past the target, record what you have shown and stop opening new lines of testing.
- At the ceiling, state the categories you didn't reach as `not-covered` and call `finish` at once. A short honest report is worth more than an unfinished thorough one.
- `sec map`, `sec check scan` and browser scripts can take minutes. Give them a longer timeout rather than running them twice.
