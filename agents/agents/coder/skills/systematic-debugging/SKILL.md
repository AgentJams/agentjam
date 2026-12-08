---
name: systematic-debugging
description: Find the root cause of a bug, a failing test or unexpected behavior before changing anything, by reproducing it, tracing the bad value back to where it starts and testing one hypothesis at a time. Use when something fails and the cause isn't already shown by evidence.
---

# Systematic Debugging

## Workflow

Find the cause before you fix anything:
1. Read the evidence in full: the whole error, the whole stack trace, the exact message, file and line. For failing CI, `dev ci` pulls the failing step and first error out of the logs in the task directory.
2. Reproduce it with the smallest command that fails every time. If it only fails sometimes, gather more data by rerunning it and logging, and don't guess. If you can't reproduce it, say what you tried.
3. Find what changed. Read `git log -p` for the files involved, compare dependency versions and configuration, and use `git bisect` when you know a commit that worked.
4. Trace the bad value back. Start where the failure shows and follow the value through its callers to the place it first goes wrong. That place is the cause, and where it surfaced is only the symptom.
5. Compare with code that works. Find the nearest thing that does the same job correctly and list every difference, without deciding in advance that one can't matter.
6. State one hypothesis as "X causes this because Y", and test it with the smallest change to one thing. If it's wrong, undo the change before you try the next.
7. Fix the cause: write a test that reproduces the failure, make one change where the value first goes wrong, and run the tests. Put nothing else in that change.

`references/tracing.md` shows how to follow a value back, and how to find the failing part of a system with several.

## When fixes keep failing

After three fixes that didn't hold, stop. Your picture of the problem is wrong, or the design is. Reread the evidence from the start, question what you assumed, and say in your summary what you ruled out. Another guess won't do better than the last three.

## Rules

While debugging:
- Don't change code to see what happens before you have a hypothesis.
- Change one thing at a time, so you know what made the difference.
- Don't guard the place the failure surfaced, such as a null check where the value is used, when the value should never have been wrong.
- "It passes now" isn't an explanation. If you can't say why it failed, you haven't found the cause.
- When the task is to investigate, the answer is the cause and its evidence: the command that reproduces it, the file and line, and what you ruled out.
