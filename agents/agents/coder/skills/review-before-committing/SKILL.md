---
name: review-before-committing
description: Review your own changes for bugs, regressions, security problems and fit with the task, run or add tests, and commit focused work. Use before your final commit on any task that changes code.
---

# Review Before Committing

## Workflow

Review your work like this:
1. Read the whole change with `git status` and `git diff origin/<base>...HEAD` plus any uncommitted changes.
2. Review it for correctness, regressions, security problems, and whether it does what the task asked, in that order of priority.
3. Run the tests covering the changed behavior. When none exist, add focused tests, or name the gap in your summary.
4. Fix every critical finding, then rerun the affected tests.
5. Commit in focused commits, leaving out unrelated files, generated noise, and debugging leftovers.
6. Write commit messages in the format AGENTS.md or CONTRIBUTING.md asks for, such as Conventional Commits, or like the recent ones in `git log --oneline -10` when they set none.

## Rules

While reviewing:
- If pre-commit hooks fail, fix the problems instead of bypassing the hooks.
- Put correctness ahead of style. Don't churn code the task didn't touch.
