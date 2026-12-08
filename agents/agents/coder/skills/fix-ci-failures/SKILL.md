---
name: fix-ci-failures
description: Reproduce failing CI jobs locally from their logs and workflow files, then make focused fixes without weakening tests. Use when given failing CI logs or asked to make a pull request's checks pass.
---

# Fix CI Failures

## Workflow

Fix the failures like this:
1. Find the first actionable error in each failed job's log. Later errors are often caused by the first.
2. Find the failing step's command in `.github/workflows/` and run the same command locally to reproduce it.
3. Fix one failure at a time with the smallest safe change, then rerun its command until it passes.
4. Rerun the other checks the workflow runs, so the fix doesn't break them.
5. Commit each fix with a message naming the failure it fixes.

## Rules

While fixing CI:
- Never skip, delete or weaken tests, and only change CI configuration when the failure is in the configuration itself.
- If a failure only happens in CI, such as a missing secret, a service the sandbox can't reach, or a flaky network call, don't guess at a code change. Explain it in your summary instead.
- End your summary with each failing job, its root error, and the fix you made.
