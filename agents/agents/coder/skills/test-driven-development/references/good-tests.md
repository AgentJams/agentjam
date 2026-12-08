# Tests worth keeping

A test earns its place when it fails if the behavior breaks and stays quiet when the behavior holds. Check each test you write against these.

## What it asserts

- Work the expected value out by hand from the requirement. Copying it from what the code printed only records what the code does today.
- Assert the result a caller sees: a return value, a response, a stored row, a rendered label. Don't assert which private helper ran or how many times.
- Give the test one reason to fail. Several unrelated assertions in one test hide which behavior broke.
- Assert exact text only when the text is the contract, such as an error code a client matches on. Otherwise a reworded message breaks a test that found no bug.
- Cover the edges the code has: empty, one, many, the boundary value and the value just past it, and the failing input.

## What it leans on

- Go through the public interface, so the test survives a rewrite of what's behind it.
- Replace only what's outside the program: the network, the clock, randomness, another service. Use the real code for everything else.
- When you do replace something, assert the behavior it enables, not that the stand-in was called.
- Don't add a method to production code only for a test to call.
- Make it repeatable: fixed clock and seed, no sleeping for a guessed time, no reliance on test order or on data another test left behind.

## Checking the test itself

- Break the code on purpose, by flipping a condition or returning early, and run the test. If it still passes, it isn't testing that code. Put the code back.
- Name it for the behavior, so a failure reads as a sentence about what stopped working.
- A snapshot of a whole page or payload fails on every unrelated change and gets regenerated without a look. Assert the fields that matter.
