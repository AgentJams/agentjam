---
name: plan-the-change
description: Plan a change that spans several files before editing, by mapping the files, fixing the shapes they share, and ordering steps that each end in a check you can run. Use when a task needs more than a couple of edits or crosses modules.
---

# Plan The Change

## Workflow

Plan before the first edit:
1. Map the files. List each file you'll create or change and the one job it has. Follow the layout the repository already uses, and don't restructure what the task doesn't need.
2. Fix the seams first. Write down the names and shapes the pieces share, such as types, function signatures, routes and table columns, so later steps agree with earlier ones.
3. Cut the work into steps. Each step is small, leaves the build and the tests passing, and ends in one check: a test that goes from failing to passing, or a command and the output you expect from it.
4. Order the steps so each builds on finished ones: shared shapes, then the code behind them, then the callers, then the cleanup.
5. Check the plan against the request. Every acceptance row from `dev ledger list` is met by some step, and every step serves a row or the request.
6. State the plan as a short numbered list before you start, then work through it, running each step's check and committing as you go.

## A step is ready when

- It names the files it touches.
- It says what will be true afterwards, not how you'll feel about it. "Handle errors" isn't a step, and "a missing file answers 404 instead of 500" is.
- Its check is a command you can run now.
- It uses the same names as the steps around it.

## When the plan is what you deliver

A task that only plans ends at the plan. Write it where the task's instructions say and in the shape they give, with each step's check written as the results that show the step done, so whoever makes the change can run them. Do steps 1 to 5, and leave the edits to them.

## Rules

While planning and following the plan:
- Leave out anything the request doesn't need, however tidy it would be.
- When a step turns out wrong, change the plan and say what changed. Don't force the code to fit it.
- When the plan shows the task is too large for one pull request, do the first part that stands alone and name the rest in your summary.
