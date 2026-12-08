---
name: repair-flaky-tests
description: Find a test that passes and fails on the same code, make its failure happen on demand, and fix the cause instead of retrying or skipping the test. Use when a test fails intermittently, when CI fails and then passes on a rerun, or during repository upkeep.
---

# Repair Flaky Tests

## Workflow

Take one flaky test, or one cause that several tests share:
1. Find the candidates. Look for tests the repository already marks, with retry counts, skip or quarantine markers and comments that say flaky, then for tests the history fixed more than once, with `git log --oneline -i --grep=flak --grep=intermittent --grep=retry`.
2. Confirm the test is flaky on the code as it is, by running it alone many times, such as `for i in $(seq 1 30); do <the command that runs it> || echo "failed on run $i"; done`. Note how often it fails and what the failure says.
3. When it never fails alone, run it the ways CI does: with the whole suite, in a random or reversed order, in parallel, and with a second copy of the suite running beside it for load.
4. Work out the cause before changing anything, following the systematic-debugging skill. `references/causes.md` lists the usual ones and how to tell them apart.
5. Make the failure happen on demand, with a fixed seed, a frozen clock, a forced order, or a delay that makes the losing side of a race lose every time. A failure you can produce at will is one you can show fixed.
6. Fix the cause: in the test when the test is wrong, and in the code when the test caught a real race or leak.
7. Run the test as many times as in step 2, in the mode it failed in, then the tests around it with `dev check --only test`.
8. Commit with a message naming the test and the cause.

## Rules

While repairing:
- Never fix flakiness with a retry, a longer sleep, a looser assertion, a skip or a quarantine. Each hides the cause, and the next change trips over it.
- A longer timeout is only a fix when the work is honestly slow and the old limit was a guess. Say so, and wait on the condition rather than the clock wherever you can.
- A flaky test sometimes means flaky code. When the test caught a real race, state leaking between requests or an order the code doesn't guarantee, fix the code and keep the test.
- Remove a retry or a quarantine marker only once the runs in step 7 pass without it.
- When you can't make the test fail at all, change nothing. Say in your summary how many runs you made, in which modes, and what the history suggests.

## Reporting

In your summary and in the pull request's description, name the test, how often it failed before and after out of how many runs, the cause, and whether the fix is in the test or in the code.
