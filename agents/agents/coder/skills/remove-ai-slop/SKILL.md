---
name: remove-ai-slop
description: Clean AI-generated slop out of your diff and your prose, such as narrating comments, needless defensive code, type-silencing casts, deep nesting and filler phrasing, without changing behavior. Use before committing a change you wrote, and before writing a commit message, a description or docs.
---

# Remove AI Slop

## Workflow

Read `git diff origin/<base>...HEAD` and remove what you introduced that doesn't match the surrounding code:
- Comments that narrate the code or are inconsistent with the file's style.
- Defensive checks and try/catch blocks that are unusual for trusted code paths.
- Casts such as `as any` that only silence type errors.
- Deep nesting that early returns would flatten.
- Any other pattern the rest of the codebase doesn't use.

## Prose

Give the comments, docs, commit messages and descriptions you wrote the same pass:
- Open with the point. Cut openers that announce or praise, and closers that recap or offer more.
- Say each thing once and plainly. Cut emphasis words, stacked hedges and adjectives that sell.
- Replace a vague claim with the specific one: the number, the name, the file.
- Name who does what, where a passive sentence hides the actor.
- Don't set up a contrast only to knock it down, and don't list three things for rhythm when you had two.

`references/prose.md` lists the patterns with examples.

## Rules

While cleaning up:
- Keep behavior unchanged unless you're fixing a clear bug.
- Make small, focused edits rather than rewrites.
