---
name: explore-a-codebase
description: Find how an unfamiliar repository does something, by starting from its entry points and names, following the calls to where the work happens, and keeping what you ran apart from what you only read. Use to answer a question about a codebase or to map the code a change will touch.
---

# Explore A Codebase

## Workflow

Go from the outside in:
1. Get the layout. Read the root README and AGENTS.md, list the top-level directories, and run `dev detect` to see the projects the repository holds and the commands that build, lint and test each one.
2. Turn the question into names to search for: the words a user sees, a route, a command, a table, a config key, an error message. Search for them with `rg`, and go to where a name is defined before reading where it's used.
3. Find the way in. Something starts the behavior, such as a route handler, a CLI command, a scheduled job, an event listener or an exported function. Start reading there.
4. Follow the calls to where the work is done, one hop at a time. At each hop note the file and line, what comes in and what goes out. Drop a branch once it leaves the question.
5. Read the tests of what you found. They show the cases the authors thought of, the fixtures to reuse, and how to run one test alone.
6. Ask the history when the code doesn't say why: `git log -S` for a name, `git log --follow` for a file, `git blame` for a line.
7. Run something that confirms it: the test for that path, the command itself, or a script of a few lines. What you watched happen outweighs what you read.

## What to bring back

- The path through the code as a short chain of hops, each as `path/to/file:line` with what it does there.
- The shapes passed along it, such as types, tables, messages and config keys, by the names the repository uses.
- Where the behavior is decided, which is where a change would go, and what else calls that place.
- The tests that cover it and the command that runs them.
- What you ran and saw, kept apart from what you only read.
- What you couldn't find, and where you looked.

## Rules

While exploring:
- Search before you read, and read before you conclude. A name that looks right may be dead code, so check that something calls it.
- Trust the code over a comment, a doc or a commit message that describes it. Where they disagree, say so.
- Generated files, vendored code and build output aren't where the behavior lives. Find what produces them.
- Keep the question in view. Note what's interesting on the way and move on.
- Leave the checkout as you found it: delete the scripts you wrote to look around, and commit nothing.
