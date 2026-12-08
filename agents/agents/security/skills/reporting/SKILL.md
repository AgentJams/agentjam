---
name: reporting
description: How to write up an assessment so the owner can act on it. Wording a finding's title, summary, steps, evidence and fix, scoring its severity with CVSS, writing the summary, stating coverage per testing category, and what the rendered report and its SARIF file contain. Read before recording the first finding.
---

# Reporting

The report is the only part of the assessment the owner sees. It has two readers: a person deciding what to fix first, who reads the summary and the list of findings, and the person fixing each one, who needs to reproduce it and know what "fixed" means. `sec report` renders it from what you recorded, so its quality is decided when each finding is written.

## What the report is made from

| You write | With | It becomes |
| --- | --- | --- |
| Each finding | `sec finding add` | A section of the report, a result in the SARIF file, an entry in `findings.json` |
| Coverage of each testing category | `sec coverage set` | The coverage table, and `coverage-ledger.json` |
| `summary.md` | the `write` tool | The opening of the report |

The owner also receives `traffic.jsonl`, the proxy's record of every request the test sent. Nothing needs writing for it.

## Writing a finding

Each field answers one question. `references/finding-fields.md` has a worked example and the common mistakes for each.

- **Title**: what is wrong and where, in one line a developer would recognize. "Order details are returned to any signed-in customer" names the weakness. "IDOR" alone doesn't.
- **Category**: the testing category it falls under, such as `ATHZ` or `WSTG-ATHZ`.
- **URL**: the one address on the origin that best shows it.
- **Summary**: what the website does, what it should do, and what that lets someone do. Two or three sentences in plain words, without the test account's password and with private data masked.
- **Steps**: numbered, one `--step` each, exact enough for someone who has never seen the application to follow.
- **Evidence**: what the script's output shows, in the same terms the output uses.
- **Fix**: what to change, as specifically as a black-box view allows, and what the correct behaviour looks like from outside, so the fix can be checked with the same script.
- **Script**: exits 0 only while the weakness is still there (`assessment-workflow` section 4).

Functional bugs are findings too. Record them under the category of the feature they break, with severity `informational` or `low` unless they have a security consequence.

## Severity

Give a CVSS 3.1 vector with `--cvss` wherever the weakness fits one, and `sec` computes the score and the rating. Use `--severity` (`critical`, `high`, `medium`, `low`, `informational`) only for what CVSS doesn't describe, such as a functional bug or a missing hardening header.

- Score what you showed, not what might follow from it. A reflected marker that needs a victim to click a link has user interaction required. Don't score it as if it ran unprompted.
- Privileges required is "low" when the test account was needed, "none" when it wasn't.
- Scope changes only when the weakness reaches something other than the website itself, such as a visitor's browser.
- When in doubt between two ratings, choose the lower and say in the summary what would raise it.

`references/severity.md` walks through each metric with examples.

## Coverage

The coverage table tells the owner what the absence of findings means. "No findings" under a category that was `covered` is reassurance. Under one that was `not-covered` it is nothing at all, and the report must make the difference obvious.

- `covered`: the checks that category's guide calls for were carried out on the parts of the application that have the feature.
- `partial`: some were. The note says which, and what was left.
- `not-covered`: none were. The note says why.
- `not-applicable`: the application has no such feature. The note says what you looked for to conclude that.

## The summary

`summary.md` is at most a page, in this order:

1. What was tested: the origin, signed in or signed out, and what the requester asked for.
2. How the website held up, in one or two sentences an owner can repeat to someone else.
3. The findings that matter most, each in a line, most severe first.
4. What couldn't be tested and why, including anything the proxy refused.
5. Anything the test created on the website that the owner may want to remove.

Write it last, in plain prose, without the test account's password, tokens or unmasked private data.

## Before finishing

`sec report --check` lists what keeps the report from being rendered: a finding whose script no longer reproduces, a category with no coverage stated, a missing or too-short summary. Fix each, or drop the finding with `sec finding drop <id> --reason "..."` when it turned out to be a false positive. Dropped findings stay in the report, listed as not confirmed with the reason.
