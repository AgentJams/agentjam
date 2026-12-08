---
name: performance
description: Make code faster or lighter by measuring first, finding where the time or memory goes, fixing the largest cost and measuring again. Use when a task reports something slow or heavy or asks for an optimization, and when judging whether a change makes a hot path slower.
---

# Performance

## Workflow

Work from a number:
1. Measure. Reproduce the slowness on realistic data and record a number: time for a request or a run, queries per request, memory, or bundle size. Run it a few times to see the noise.
2. Find where the cost is with a profiler, the query log, `EXPLAIN`, or timers around each stage. Don't guess, since the slow part is often not where it looks.
3. Fix the largest cost, and only that one.
4. Measure again the same way. Keep the change when the gain is clearly larger than the noise, and revert it when it isn't.
5. Repeat while the number is still off target.
6. Guard the gain where the repository has a place for it, such as a benchmark, a query-count assertion or a size budget.

## Common costs

- A query per item of a list, where one query or a join would fetch them together.
- A filter or a sort on a column with no index, or a query that reads columns and rows nobody uses.
- A list with no limit, and whole files or tables read into memory when a stream would do.
- The same work redone in a loop, or on every request, when its inputs didn't change.
- Calls made one after another that don't depend on each other.
- In a browser: a large bundle on first load, images without dimensions or at full size, a component that re-renders on every keystroke, and reading layout between writes.

## Rules

While optimizing:
- Don't trade correctness for speed, and run the tests after each change.
- Add a cache only when you can say what invalidates it, and write a test that it does.
- Leave code that didn't show up in the measurement alone, even when it looks slow.
- Put the before and after numbers, and how you measured them, in your summary and in the pull request's description.

## When reviewing

Report a performance problem only where you can point at the loop or the query and say why it runs often or over data that grows. Name the cost, such as one query per row, and don't speculate about micro-optimizations.
