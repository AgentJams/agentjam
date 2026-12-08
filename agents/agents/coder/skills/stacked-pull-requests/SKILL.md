---
name: stacked-pull-requests
description: How to build a pull request on top of another pull request's branch, keep the layer focused, keep its diff clean, and drop the parent's commits once it merges. Use when the base branch is another pull request's branch, when the task stacks on, depends on, or splits work across pull requests, or when a parent pull request was merged.
---

# Stacked Pull Requests

## How stacks work here

A stacked pull request is opened against another pull request's branch instead of the default branch, so its diff only shows its own layer. When your instructions say the base branch is another pull request's head branch, your branch was created from it and your pull request will be opened against it.

## Workflow

Build the layer like this:
1. Read the parent layer's changes with `git log --oneline origin/<base> -20` and `git show` before editing, so your layer builds on them instead of redoing them.
2. Keep your changes to this layer's task. Only touch the parent's code when your layer can't work otherwise, and say why in the pull request body.
3. Check that only your layer is in the diff with `git diff origin/<base>...HEAD --stat`.
4. Start the pull request body by naming the layer it builds on and what this layer adds.

## When the parent merges

Once the parent pull request is squash-merged, this pull request's base becomes the branch the parent merged into, and the parent's original commits are still on this branch, so they conflict with their squashed copy. If your instructions say the branch may be rewritten, find this layer's first commit in `git log --oneline --reverse origin/<base>..HEAD`, which also lists the parent's commits, and drop the parent's commits with `git rebase --onto origin/<base> <first commit>^`. Otherwise, merge origin/<base> in, following the resolve-merge-conflicts skill.

## Rules

In a stack:
- While the parent is open, never merge the default branch into a stacked branch. Syncing with it is the parent pull request's job, and merging it here drags unrelated changes into this layer's diff.
- One task opens one layer, unless your instructions say it may open more than one pull request, when the split-into-pull-requests skill shows how. Otherwise, when the work would be clearer as several layers, finish the bottom one and list the remaining layers in your final summary, so the requester can stack them on this pull request.
