---
name: database-migrations
description: Change a database schema, or retire a field, endpoint or code path, in steps that keep the old and new code working side by side, with a tested way back. Use when a change adds, alters or drops tables, columns or indexes, backfills data, or removes something callers still use, and when reviewing such a change.
---

# Database Migrations

## Workflow

Change a schema like this:
1. Find how the repository migrates: the tool, the directory, the naming, and how migrations run in CI and on deploy. Follow it, and never edit a migration that has already shipped. Add a new one.
2. Split the change into expand, migrate and contract. After each step the code that ran before it and the code that runs after it must both work, because during a deploy both are running.
3. Expand: add the new column, table or index without touching the old one. New columns are nullable or have a default.
4. Migrate: write to both, backfill the existing rows, then switch the reads. Backfill in batches that can be rerun and resumed, outside the transaction that changes the schema.
5. Contract: drop the old column or path only once nothing reads it, which is usually a later pull request. Say so in your summary instead of dropping it now.
6. Write the way back when the tool has one, and run the migration up, down and up again against a local database. When going back would lose data, say so in the pull request's description.
7. Run the migration against rows that look like production's, not an empty table, then run the tests.

## Operations that break a running system

Each of these needs the expand, migrate and contract steps instead of one statement:
- Renaming a column or a table, since the code still running asks for the old name. Add the new one, copy, switch, then drop.
- Adding a NOT NULL column without a default, or tightening a column to NOT NULL before every row is filled.
- Changing a column's type in place.
- Dropping a column, a table or an enum value the running code still reads or writes.
- Building an index, or validating a foreign key or a constraint, in a way that locks a large table. Use the database's concurrent or deferred form, such as `CREATE INDEX CONCURRENTLY` in Postgres.
- Rewriting many rows in one transaction, which holds locks and bloats the log.

## Retiring code and APIs

The same steps retire a field, an endpoint or a function others call: ship the replacement, move every caller you can find with `rg`, mark the old one deprecated where the repository has a way to, and remove it only once nothing uses it. Removing first and fixing callers afterwards breaks whoever you didn't find.

## Reporting

In the pull request's description, give the order to deploy and run things in, roughly how long the migration takes or locks, and how to roll back.

## When reviewing

Check the change against the lists above. A finding names the statement, and what fails for the code that is running while it is applied or rolled back.
