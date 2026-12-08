# Contributing to AgentJam

Thanks for your interest in contributing! This guide covers how the repository is laid out, how to set it up, and what we look for in a pull request.

To report a security vulnerability, follow [SECURITY.md](SECURITY.md) instead of opening an issue.

## Repository layout

The repository has two areas, each its own pnpm workspace with its own lockfile:

- [`sdk/`](sdk) holds the JS and Python SDKs and their docs site.
- [`agents/`](agents) holds the agents AgentJam runs on its hosted network, built only on the SDK's public API.

Information only flows from `sdk/` into `agents/`. The SDK never mentions specific agents, and no code imports from, or points a relative path into, the other area. The root tooling configs are the only shared files.

## Setup

Install [mise](https://mise.jdx.dev), then run this once per clone to install the git hooks and [uv](https://docs.astral.sh/uv/):

```sh
mise trust && mise install
```

Then follow the area's own setup:

- **JS SDK:** `cd sdk/packages/js && pnpm install`
- **Python SDK:** `cd sdk/packages/python && uv sync`
- **Agents:** `cd agents && pnpm install && pnpm build`

[`sdk/README.md`](sdk/README.md) and [`agents/README.md`](agents/README.md) list each area's commands.

## Making a change

1. Open an issue first for anything bigger than a small fix, so we can agree on the approach before you write it.
2. Write tests first. Every new piece of logic comes with tests, and a bug fix with a test that fails without it.
3. Keep a commit to one area: a commit that touches `sdk/` doesn't touch `agents/`, and its message describes only that area's change.
4. A change to one SDK keeps the same names, semantics and defaults in the other, translated into each language's idiom.
5. Never commit a `.env` file or a credential. Each agent lists the variables it needs in its `.envtemplate`.

## Code style

Optimize for the next human who reads the code:

- Name functions with a verb that says precisely what they do, such as `computeTaskCost()`, and use whole words rather than abbreviations.
- Use whitespace to group the lines that belong together, and keep each line as simple as it can be.
- Comment only what the code can't say: a counterintuitive constraint, prefixed `WARNING:`, or an invariant, prefixed `Invariant:`.
- Prettier and oxlint format and lint TypeScript, and ruff and mypy check Python. The pre-commit hook runs them on staged files.

[`AGENTS.md`](AGENTS.md) and each area's own `AGENTS.md` hold the full conventions.

## Pull requests

Before opening a pull request, check that the area you changed passes what CI runs:

- **JS SDK:** `pnpm format:check && pnpm lint && pnpm typecheck && pnpm test`
- **Python SDK:** `uv run ruff format --check . && uv run ruff check . && uv run mypy && uv run pytest`
- **Agents:** `pnpm format:check && pnpm build && pnpm lint && pnpm typecheck && pnpm test`
- **Docs:** `npx mint validate` in `sdk/docs`

Describe what the change does and why, and link the issue it addresses. Keep pull requests focused: several small ones are easier to review than one large one.

## License

By contributing, you agree that your contributions are licensed under the [Apache License 2.0](LICENSE).
