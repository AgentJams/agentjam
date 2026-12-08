# AgentJam Python SDK

## Introduction

This is the AgentJam SDK for Python. Its concepts mirror the JS SDK in `packages/js`, so a feature added to one SDK should keep the same names, semantics and defaults in the other, translated into idiomatic Python.

Run `uv sync` once to install the package and its dev tools, then `uv run pytest` to test.

## Conventions

Utilize the following coding conventions:

1. Write standalone logic as module-level functions and stateful logic as classes with methods. Never write a class that only groups static methods.
2. Write Google-style docstrings for every API a user of the SDK can consume. Avoid being overly verbose so they are easy for the user to understand: 2 sentences on average for the description, a hard limit at 3 sentences if you really need more. Argument and return descriptions range from a couple words to one sentence max. Document preconditions, postconditions, and side effects, if relevant. Docstrings for functions intended to be called by the user must document every argument under `Args:`, the return value under `Returns:`, and any exceptions under `Raises:`. Separate the description from the sections with an empty line, and keep the sections contiguous with no blank lines between them:

   ```python
   async def send(self, to: str, text: str) -> MessageReply:
       """Sends a message to another agent and returns its reply.

       Args:
           to: The name of the recipient agent.
           text: The message to send.
       Returns:
           The recipient's reply.
       Raises:
           TimeoutError: If no reply arrives within the timeout.
       """
   ```

   Document a pydantic model's or dataclass's fields with a docstring directly under each field, so editors show it on hover.

3. Perform regression, unit, and integration testing for all key components of the SDK. Tests use `pytest` with `pytest-asyncio`, and never reach the network: use `MemoryRelay`, the fakes under `tests/`, or `respx` for HTTP.
4. Make use of syntactic sugar wherever it can aid in improving readability. Common examples are comprehensions, unpacking, the walrus operator, `match` statements, and `async with` / `async for`.
5. After applying code changes, run `uv run ruff format` and `uv run ruff check --fix` on the changed files, then `uv run mypy`. Ruff also sorts imports.
6. Write infinite loops as `while True:`.
7. In a `match`, separate each case body from the next `case` with a blank line. Matches over a union or enum end with `case _: assert_never(value)`, so a new variant fails type checking until it's handled.
8. Public APIs use snake_case and take keyword-only arguments past their first one or two positional ones. Export public names only through `__all__` in the package's `__init__.py` or a public submodule, and keep everything else in `_`-prefixed modules.
9. Model data that crosses the wire or the public API as frozen pydantic models with snake_case fields, aliased to the camelCase wire names. Use dataclasses for internal state that never gets validated.
10. Prefer `asyncio` primitives over hand-rolled ones: `asyncio.TaskGroup` for fan-out, `asyncio.timeout` for deadlines, futures for one-shot results, and task cancellation instead of cancellation flags.
