---
name: write-pull-request-description
description: Write a pull request title and a Markdown description that follows the repository's conventions and pull request template, or a default one, matches the diff, guides reviewers to the core changes, calls out risks, and lists the checks you ran. Use when writing the pull request's title and description files.
---

# Write The Pull Request Description

## Workflow

Write /home/user/pull_request.json and /home/user/pull_request.md like this:
1. Reread the final diff with `git diff origin/<base>...HEAD --stat` and `git log origin/<base>..HEAD`, so the description matches what actually changed.
2. Check AGENTS.md, CLAUDE.md and CONTRIBUTING.md for pull request conventions, such as a title format or sections every description needs. They come before the template and the defaults below.
3. Write a title under 72 characters that says what the change does, in the imperative mood unless the conventions set another format, to /home/user/pull_request.json as {"title": "..."}.
4. Look for the repository's pull request template with `git ls-files | rg -i 'pull_request_template'`, which finds it in `.github/`, `docs/`, the repository's root, or `.github/PULL_REQUEST_TEMPLATE/`.
5. If there's a template, fill it in: keep its headings, order and checklists, check only the boxes that are true, and replace every placeholder and HTML comment. When there are several, use the one that fits the change.
6. If there's none, follow the default template in `references/default-template.md`, adding any sections the conventions require.
7. Write the description to /home/user/pull_request.md as plain Markdown, not JSON.

## Formatting

Write GitHub Markdown:
- Use real line breaks, a blank line between blocks, `##` headings, `-` bullets, and backticks around paths, symbols and commands.
- Don't repeat the title as a heading, and don't hard-wrap the lines of a paragraph.
- Describe the checks you ran and what they showed, and never label them with verdicts such as VERIFIED, NOT VERIFIED or INCONCLUSIVE.

## Testing

Reviewers rerun the checks from their own clone, where this sandbox's tools don't exist:
- List each command as a reviewer would run it from the repository's root, followed by what it showed, such as `cd packages/api && pnpm exec vitest run tests/coupons.test.ts`: the new test fails without the fix and passes with it.
- Copy the commands from the "Commands run" lines that `dev check` and `dev prove` print, which are already written that way.
- Never name `dev`, its subcommands or the task directory in the description, not even in a code block.

## Rules

In the description:
- Never hide a behavior change inside a cleanup description.
- Write plain prose. Lead with what changed and why, give names and numbers in place of phrases such as "various improvements", and leave out selling adjectives, filler openers and a closing recap. The remove-ai-slop skill lists the patterns to cut.
- If the change is too large to review in one pull request, say how to split it.
