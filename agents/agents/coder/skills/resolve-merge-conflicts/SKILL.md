---
name: resolve-merge-conflicts
description: Bring the current branch up to date with its base branch, rebasing when the branch may be rewritten and merging otherwise, resolve every conflict with minimal edits, regenerate lockfiles, and validate the build and tests. Use when a pull request has merge conflicts, is out of date with its base branch, or when a merge or rebase stops with conflicts.
---

# Resolve Merge Conflicts

## Workflow

Resolve the conflicts like this:
1. Your instructions say whether the branch may be rewritten. If it may, rebase it onto the base branch with `git rebase origin/<base>`. If it may not, merge the base branch in with `git merge origin/<base>`, and never rebase, since rewritten history can't be pushed to it.
2. List the conflicting files with `git diff --name-only --diff-filter=U`.
3. Read both sides of each conflict and the commits behind them, such as with `git log --oneline --merge -- <file>` during a merge, then make the smallest edit that keeps both intents. When both can't be kept, keep the variant that compiles and preserves public behavior.
4. Regenerate lockfiles and generated files with their tools, such as `pnpm install`, instead of editing them by hand.
5. Check that no conflict markers remain with `rg -n '^(<<<<<<<|=======|>>>>>>>)( |$)'`.
6. Run the build, type checks, linters and the tests covering the conflicting files.
7. Stage the resolved files, then finish a merge with `git commit --no-edit`, or continue a rebase with `git rebase --continue` after each conflicting commit.

## Rules

While resolving:
- Never refactor beyond what the conflict needs.
- If git reports no merge base, say so in your summary instead of forcing the merge with --allow-unrelated-histories.
- Never abandon a rebase halfway: finish it, or run `git rebase --abort` and merge instead.
- End your summary with the files you resolved, the notable choices you made, and the build and test results.
