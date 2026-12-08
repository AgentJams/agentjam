---
name: security-review
description: Review a change for security problems by naming who can send each input, tracing it to where it is used, and reporting only what the source shows, each with its path, impact and smallest fix. Use when reviewing a pull request, and on your own change when it handles input, access, files, secrets or money.
---

# Security Review

## Workflow

Review the change and the code it reaches:
1. List what the change touches with `git diff origin/<base>...HEAD --stat`, and pick out where input enters: routes, handlers, webhooks, queue jobs, command-line arguments, file parsers and CI workflows.
2. Name the boundary for each entry: who can send this input, such as anyone, a signed-in user, another tenant or an internal service, and what they must not be able to do.
3. Run `dev scan`, which checks the changed lines for secrets and unsafe patterns and writes `/home/user/task/scan.json`. Treat each hit as a lead to read, not as a finding.
4. Trace each input from its entry to where it is used: a query, a shell command, a file path, a URL to fetch, a template, a deserializer, a redirect or a log line. Read the code on the way, and note every check and every place one is missing.
5. Check access: every operation establishes who the caller is and that the thing they named is theirs, on the server. Look for a lookup by id with no owner filter, a route missing the check its neighbors have, and a request body that can set fields such as a role or an owner.
6. Check secrets: none in code, logs, error messages, URLs or the client's bundle. Tokens are compared in constant time, come from the platform's secure random source, and expire.
7. Check the logic: steps that can be skipped or replayed, quantities that can be negative, zero or huge, a check followed by an act with a gap between them, and limits a caller can raise for themselves.
8. Write up what holds.

`references/attack-classes.md` lists what to look for at each kind of use.

## A finding

Report a problem only when you can give all four:
- The input an attacker controls, and who that attacker is.
- The path from entry to use, by file and line.
- The check that's missing or wrong.
- What the attacker gains, in terms of the boundary you named.

Rate it by that impact, not by the name of its class. Give the smallest fix that closes it, such as a parameterized query or an owner filter, and not a redesign. When you suspect a problem but can't trace it, ask it as a question and say what you couldn't see.

## Rules

While reviewing for security:
- Check what the framework already does before reporting: an ORM binds parameters and a template engine escapes output, until code reaches for a raw query or an unescaped insert.
- Don't report "could be vulnerable if" with no path, a missing hardening header as a serious finding, or test fixtures and local-only scripts as production risks.
- Never probe a live system. Reason from the source, and run only the checkout's own tests.
- Never copy a secret you find into your output. Name the file and line.
