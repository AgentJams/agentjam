---
name: verify-changes
description: Prove a change works with compile and type checks plus a before and after comparison against the base branch, claim only what a fresh run showed, and report plainly what the comparison showed. Use when fixing a bug, changing behavior, before saying anything works or passes, or when the task asks for evidence that something works.
---

# Verify Changes

## Workflow

Prove the change works like this:
1. Run the repository's compile and type-check commands, which `dev check` finds and runs for the projects you changed, group any errors by file, fix the most certain ones first, and rerun until they're clean.
2. Restate what the change claims to do as something a check could disprove: a condition, what to measure, and the expected result.
3. Capture a baseline from the base branch without leaving your branch, by checking it out in a worktree with `git worktree add /tmp/baseline origin/<base>`.
4. Run the same test, script or request against the baseline and your branch, and compare the raw output.
5. Remove the worktree with `git worktree remove /tmp/baseline` when you're done.

`scripts/compare.sh` does steps 3 to 5 for one command: `bash /home/user/.agentjam/skills/verify-changes/scripts/compare.sh origin/<base> -- <command>` runs the command in a clean worktree of the base and in your checkout, prints each run's exit code and output and the difference between them, and removes the worktree. The baseline has no installed dependencies, so make installing them part of the command when it needs them, such as `sh -c 'npm ci --silent && npm test'`.

When the change comes with tests, `dev prove --test <path> -- <command>` shows that they pass with it and fail without it. Give it the bare command that runs them, such as `dev prove --test tests/coupons.test.ts -- pnpm exec vitest run tests/coupons.test.ts`, not a `bash -lc` wrapper: it runs the command with `sh` from the repository's root, in your shell's environment. When the tests must run from a project's directory, pass the whole command as one quoted argument, such as `dev prove --test packages/api/tests/coupons.test.ts -- 'cd packages/api && pnpm exec vitest run tests/coupons.test.ts'`.

## Claims

Before you say something works, passes or is fixed:
- Run the command that shows it after your last edit, and read its whole output and its exit code. A run from before the edit shows nothing about the code as it is now.
- Claim only what that run showed. A clean linter doesn't show that the build passes, and passing unit tests don't show that the page renders.
- "Should work", "probably fine" and "looks right" mean you haven't run it. Run it, or say that you didn't and why.
- When a check fails and you can't fix it, say so and quote the failure. Don't leave it out.

## Reporting

Say plainly in your summary whether the comparison confirmed the change, contradicted it, or couldn't be made fairly, and never soften a negative result. In the pull request's description, list under Testing each command from the "Commands run" lines `dev check` and `dev prove` printed, which are written as a reviewer runs them from the repository's root, and what it showed, without verdict labels. Reviewers don't have `dev`, so the description never names it.
