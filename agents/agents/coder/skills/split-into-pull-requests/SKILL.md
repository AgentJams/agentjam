---
name: split-into-pull-requests
description: How to split one task's change into several pull requests a reviewer can judge apart, each on a branch of its own, stacked or independent, and list them in the manifest the agent opens them from. Use only when your instructions say this task may open more than one pull request and the change reads better as several.
---

# Split Into Pull Requests

## When to split

Split when the change has parts a reviewer can judge apart: a refactor that prepares the ground and then the feature on it, a backend change and then the frontend that uses it, or fixes that don't touch each other. Don't split a small change, and never into more pull requests than your instructions allow. One pull request is a fine answer: then commit on your own branch and write the pull request files as usual, with no manifest.

## Branches

Give each part a branch of its own:

1. Name each branch after your branch and the part's id, `<your branch>-<id>`, with an id of lowercase letters, digits and dashes, such as `api`. Your instructions name your branch.
2. A part that builds on another part's code is stacked: create its branch from that part's branch, as in `git switch -c <your branch>-ui <your branch>-api`. A part that stands alone starts from the base, as in `git switch -c <your branch>-docs origin/<base>`.
3. Commit each part on its own branch, following the review-before-committing skill, and run `dev check` on every branch before you finish, since each is merged on its own.
4. When you change a branch others are stacked on, rebase the ones above it in order, such as with `git rebase --update-refs` from the top branch, so each keeps only its own layer.

## Acceptance rows

Every row of the ledger belongs to exactly one part: the one whose diff shows it met. A reviewer judges each part's diff against its own base by its rows alone, so a row a part relies on but doesn't change belongs to the part that changes it.

## The manifest

List the parts in /home/user/pull_requests.json in the order they merge, each before any part stacked on it:

```json
{
  "pullRequests": [
    {
      "id": "api",
      "branch": "<your branch>-api",
      "base": "base",
      "title": "Add the coupon API",
      "descriptionPath": "/home/user/pull_requests/api.md",
      "rows": ["r1", "r2"]
    },
    {
      "id": "ui",
      "branch": "<your branch>-ui",
      "base": "api",
      "title": "Show coupons at checkout",
      "descriptionPath": "/home/user/pull_requests/ui.md",
      "rows": ["r3"]
    }
  ]
}
```

Fill it in like this:

- `base` is `"base"` for a part opened against the task's base branch, or the id of the earlier part it stacks on.
- Write each part's description to its own file in /home/user/pull_requests/, following the write-pull-request-description skill, and say in a stacked part's description what it adds to the part below it.
- Don't write /home/user/pull_request.json or /home/user/pull_request.md as well, since the manifest takes their place.

## Finishing

End with every part committed on its branch. The finish check holds the manifest to these rules and tells you what to fix, and once you finish, the agent pushes every branch and opens the pull requests in the manifest's order.
