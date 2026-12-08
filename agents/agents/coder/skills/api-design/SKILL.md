---
name: api-design
description: Design or change an interface others call, such as an HTTP endpoint, a library's exports or a module boundary, so it matches the conventions around it, changes without breaking callers and rejects bad input at the edge. Use when adding or changing an API, and when reviewing a change to one.
---

# API Design

## Workflow

Design the interface before the code behind it:
1. Read the interfaces next to it for naming, casing, the error shape, pagination, versioning and authentication. Match them, since a caller learns one convention, and consistency matters more than your preference.
2. Write the contract first: the request and response types or the schema, each error, and which fields are optional. Callers build on everything they can observe, including ordering, error text and undocumented fields, so expose only what you mean to keep.
3. Change by adding. A new optional field or a new endpoint is safe. Removing or renaming a field, changing its type or meaning, or making an optional input required breaks callers, and needs a new version or a deprecation step the pull request's description names.
4. Validate at the edge. Parse input once into typed values where it enters, reject what's missing, malformed, unknown or too large, and trust it inside. Treat a third party's response as input too.
5. Give every error the same shape, a status or code a client can branch on, and a message that says what to fix. Never return stack traces, queries or internal paths.
6. Write tests against the contract: the status and shape of success, each error, and what a caller without permission gets.

## Details that callers trip over

- A list endpoint takes a limit, has a maximum, and returns a stable order with a cursor or a page.
- A write a client may retry is idempotent, by design or through an idempotency key.
- Names are full words in one casing. Resources are nouns, and booleans read as a statement, such as `isArchived`.
- Times are ISO 8601 in UTC, money is an integer of the smallest unit with a currency, and identifiers are strings.
- An absent value is one thing, either left out or null, and the same throughout.
- A function takes one options object once it has more than a few arguments, and doesn't take a boolean that flips what it does.

## When reviewing

Compare the interface with the base branch's. Report a field that was removed, renamed or retyped, an error that doesn't follow the shared shape, input that reaches the code unvalidated, and a list with no bound. Name the caller that breaks and how.
