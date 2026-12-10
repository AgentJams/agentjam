# Default pull request description

Use this when the repository has no pull request template. Add any section its conventions require, and leave out the Risks section when there are none. Under Testing, write each command as a reviewer would run it from the repository's root, such as `cd packages/api && pnpm exec vitest run tests/coupons.test.ts`, never as a `dev` command or with a path into the task directory.

```markdown
## Summary

One or two sentences on what changed and why.

## Changes

- The core changes first, naming the files and symbols involved.
- Generated or mechanical changes last, marked as such.

## Risks

- Behavior changes, migrations and the order to run them in, and anything you couldn't finish.

## Testing

- `the command, as a reviewer runs it from the repository's root`: what it showed.
```
