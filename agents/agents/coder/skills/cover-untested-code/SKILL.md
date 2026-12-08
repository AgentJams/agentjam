---
name: cover-untested-code
description: Find code that matters and that no test exercises, and add tests that pin down what it does through its public interface, without changing the code. Use when asked to add tests or raise coverage, or during repository upkeep.
---

# Cover Untested Code

## Workflow

Take one module, or one behavior that crosses a few:
1. Measure before choosing. Run the repository's own coverage command when it has one, such as a coverage script in its manifest, `pytest --cov` or `go test -cover ./...`, and otherwise look for source files that no test imports or names.
2. Choose where a missing test costs most rather than where the number is lowest: code that handles money, permissions, deletion or input from outside, code that changes often, which `git log --since='6 months ago' --name-only --format= | sort | uniq -c | sort -rn | head -30` lists, and code whose bugs were fixed before without a test.
3. Read the code and write down what it promises: each input it accepts, each result, each error and each boundary. Its callers and its documentation say what was meant, and the code shows what happens.
4. Write the tests through the public interface, one behavior per test, named for what it shows, in the style and the place of the tests beside it.
5. Run each new test and see it pass, then show it can fail: break the behavior it checks by hand, watch the test fail for that reason, and put the code back. `dev prove` isn't for this, since it compares against the base commit and the code under test didn't change.
6. Measure again, and run `dev check`.
7. Commit the tests with a message naming what they cover.

## What to test

Spend the tests on:
- Boundaries: empty, one, many, the largest allowed and just past it.
- Every error the code raises on purpose, and what it leaves behind when it does.
- Branches that decide something a user would notice.
- Behavior a past bug fix introduced, so it can't quietly come back.

Leave alone what a test can say nothing useful about: generated code, plain data definitions, thin wrappers over a library, and code about to be deleted.

## Rules

While adding tests:
- Don't change the code under test in the same pull request, beyond exporting what was already meant to be public. When it can't be tested as it stands, say what stands in the way.
- A test that surprises you has found something. When the code does what its callers or its documentation say it shouldn't, don't write a test that pins the wrong behavior down and don't fix it here. Leave that test out, and report the bug in your summary with how to reproduce it.
- Never write a test to move a number. A test without an assertion, one that asserts what it just mocked, and one that repeats the implementation line by line all add coverage and show nothing.
- Mock only at the edges of the system: the network, the clock, and the file system when it must be. Mocking the code's own collaborators tests the mocks.
- Never lower a coverage threshold or exclude a file from coverage to make a check pass.

## Reporting

In the pull request's description, say what is covered now that wasn't, the coverage before and after when the repository measures it, and any behavior you found that looks wrong.
