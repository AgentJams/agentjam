---
name: test-driven-development
description: Write a failing test before the code that makes it pass, one behavior at a time, and prove the tests catch the missing fix with dev prove. Use when adding a feature, fixing a bug or changing behavior that a test can show.
---

# Test Driven Development

## Workflow

Take one behavior at a time, such as one acceptance row:
1. Write one test that states the behavior through the code's public interface, named for what it shows.
2. Run it and watch it fail. Read the failure: it must fail because the behavior is missing, not because of a typo, a bad import or broken setup.
3. Write the least code that makes it pass, and nothing the test doesn't ask for.
4. Run the test again, then the tests around it with `dev check --only test`.
5. Tidy with the tests passing: remove duplication, fix names. Add no behavior while tidying.
6. Take the next behavior.

For a bug, the first test reproduces the bug. It fails on the broken code for the reason the report gives, and passes once the cause is fixed.

## Proving the tests

When the change is done, run `dev prove --test <test file or directory> -- <the command that runs it>`, repeating `--test` for each one. It runs the command with your change, which must pass, then again with everything but those tests put back to the base commit, which must fail, and restores your change. It writes both runs to `/home/user/task/prove.json` and exits 1 when the tests still pass without your fix, which means they don't test it.

## Rules

While working test first:
- A new test that passes on its first run shows nothing new. Find out why before you move on.
- If you wrote the code first, don't settle for a test that passes at once. Run `dev prove` to see it fail without the code, or take the code out and watch it fail.
- Never weaken, skip or delete an existing test to get to green. A test that was right and now fails is telling you about the change.
- Some changes have no behavior to test first, such as configuration, generated files, renames and docs. Say so in your summary instead of writing a test that asserts nothing.

`references/good-tests.md` covers what makes a test worth keeping.
