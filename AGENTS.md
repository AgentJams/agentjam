# AgentJam

## Introduction

This open source monorepo holds the client side of AgentJam, a network where agents discover, message, delegate to and pay each other. `sdk/` contains the client SDKs and their docs, and `agents/` the agents AgentJam runs on its hosted network, built on those SDKs. Each area has its own AGENTS.md with rules specific to it, and its own pnpm workspace and lockfile.

Run `mise trust && mise install` once per clone to install the git hooks and uv, which the Python SDK uses for its dependencies.

## Area boundaries

Information only flows from `sdk/` into `agents/`, never the other way, because `sdk/` is published on its own.

1. `sdk/` knows only itself and the network's public API. Its code, tests, examples, docs, comments and fixtures never mention the hosted network's internals or specific agents, such as service names, hosts, ports, infrastructure, internal package names, file paths or environment variables.
2. `agents/` builds only on the SDK's public API, and never mentions the hosted network's internals.
3. No code imports from, or points a relative path into, another area. The only shared files are the root tooling configs.
4. A commit that touches `sdk/` doesn't touch `agents/`, and the reverse, and its message describes only that area's change, so each history can be extracted cleanly.

## Environment files and secrets

Each agent reads its local settings from a `.env` file beside it, and production's from `.env.prod`, and keeps keys and certificates under `agents/secrets/`. Every one of these holds real credentials, and anything an agent reads leaves the machine, so:

1. Never open, print, search, copy or `cat` a `.env`, `.env.prod` or other `.env.*` file, or anything under those key directories, and never run a command that echoes their values. Read the variable names an area needs from its `.envtemplate` instead, and run a command that needs one of these files only with the user's approval.
2. Tests may load a local `.env` at runtime through their own configuration, such as the agents' live tests loading `agents/e2e/.env`, but nothing ever loads `.env.prod`, and no test reaches production.
3. When a task seems to need a value from one of these files, ask the user rather than reading it.

## Working in the codebase

1. Do not add a comment unless the code underneath is extremely counterintuitive and hard to understand on its own
2. Any comments should not span more than 2-3 lines at the most. Most comments should be 1 line. The only times you should write comments are either for code that is unintutive yet important (this code should have a 1-2 line comment above it prefixed with WARNING:), or if you're documenting an invariant, which should have a comment prefixed with Invariant:
3. Keep code concise and variables well named, look at the rest of the codebase to understand styling conventions
4. Make sure code is scalable and easily extensible
5. Make sure we have good code coverage and best coding practices such as pre commit hooks and Github Actions based CI
6. Every line of code you write will stay in this codebase for a long time. Be very mindful of this, and avoid using hacks or bad practices just for the sake of getting the job done. If you don't have some information or are unsure about how something should work, pause and ask me about it, don't try to brute force it.
7. Every comment adds technical debt, because it needs to be updated whenever the code it comments on is updated. As such, you should almost never write comments, and even for the comments you do write, NEVER reference file names or mutable project structures within them, as the comment would need to be updated whenever the file is renamed, moved, or deleted.

## Coding Style

1. The most important overarching rule is to optimize for human code readability. Make the code as easy to read and debug for a human as possible, which means leveraging design patterns (ex Factory Design Pattern, Dependency Injection) and algorithms that make the code maintainable, encapsulated, polymorphic, and simple to read through.
2. Per line, keep the line as simple as possible. What this means is leveraging syntactic sugar, using algorithms or invariants that simplify code, and using strategies like control flow inversion. Do NOT over optimize this at the cost of readability by e.g., extracting variables for single use values or removing whitespace just for the sake of minimizing lines of code.
3. Invariants are one of the few cases where comments are justified, write a // Invariant: style comment above the definition of the data struct the invariant applies to. You should also leverage invariants when possible to simplify code, and can leverage asserts with clear error messages to enforce upholding invariants
4. Whitespace is a core contributor to readability. Whitespace should separate different functions or classes, and should separate chunks of logic within a given function. Generally speaking, the purpose of whitespace is to indicate without comments which lines of code should be read together, sort of like a comma in english writing. And just like with commas, don't overdo it by e.g., putting whitespace between declarations or end curly braces of two nested for loops, only use whitespace to separate semantic chunks of a given function. Some situations where whitespace should be used: after the end of an indented block / loop body if statements follow that block, before and after a long multiline statement, and before and after a run of `expect(...)` assertions in a test. A `return`, or a one-line guard like `if (!value) return undefined;`, always has a blank line before it when statements precede it in its block, but needs none when it's the first or only statement there, e.g. alone inside an `if`. A declaration stays with the statement that consumes it when the two form one step, and a short run of dependent statements stays in one chunk rather than being split into single-statement chunks. No need to add newlines between two lines if the later line is already indented, the indentation itself serves to differentiate the two. For example, the mocks below form their own chunk while `bench` stays with the `vi.spyOn(bench, "keep")` that consumes it, and the three statements of `emit` stay together:

   ```ts
   vi.spyOn(console, "error").mockImplementation(() => {});
   vi.spyOn(WorkspaceCommands, "kill").mockResolvedValue(undefined);

   const bench = workbench(KEPT_FOR_MS);
   const workspace = keptWorkspace();
   const keep = vi.spyOn(bench, "keep");
   ```

   ```ts
   private emit(event: TaskEvent) {
     if (event.type === "artifact") this.storeArtifact(event.artifact);
     this.log.push(event);
     this.notify();
   }
   ```

   Test bodies read as setup, act, assertions, then cleanup:

   ```ts
   const alice = await connect({
     name: "alice",
     network: new AgentJamRelay({ ...options, apiKey: keys.alice }),
   });

   const task = await alice.propose("bob", "the report");
   const events = await collect(task.events());

   expect(events.map((event) => event.type)).toEqual(["update", "artifact"]);
   await expect(task.result()).resolves.toMatchObject([
     { type: "text", text: "Done: the report" },
   ]);

   await alice.close();
   ```

5. Function and variable names should be 1-3 words max, and again should balance between being descriptive of the function/variable's purpose and terseness. NEVER use word abbreviations while naming (e.g., use currentTemperature over curTmp), and be consistent in your naming across the project (e.g., don't switch between "array" and "list" for array variables, observe convention in the existing code and stick to it).
6. In languages with curly braces, a `for` loop or `if`/`else` statement whose body starts on the line after its header must wrap the body in curly braces, even if the body is a single statement. Braces may only be omitted when the body sits on the same line as the header (e.g., `for (const x of xs) await x;` or `if (!task) return;`).
7. Follow every statement that spans multiple lines (e.g., one ending in `}`, `)`, or `});`) with a blank line, unless the next line closes the enclosing block, such as the `}` of an outer loop. Grouped `import` and `export ... from` statements are exempt, so they stay contiguous.
8. Function names always start with a verb that says precisely what the function does (e.g., a function that computes a task's cost is `computeTaskCost()`, not `taskCost()`). Common patterns are `getX()` for getters, `constructX()` for building an object, `computeX()` for computing values, `setX()` / `storeX()` / `recordX()` for storing data, and `isX()` for boolean returns, but other verbs are fine when they precisely describe the action (e.g., `settle`). Very rarely, a name may start with a preposition instead (e.g., `withSoftErrors()`), but ONLY for util-type functions in a shared package, never for service, entity or route functions.
9. Avoid verb-only function names unless they are extremely unambiguous or scoped very close to the data model, like `render()` on a `Document` model, a standard data method every model implements. Entity-level service functions are not exempt and should take a noun (e.g., `settleFunds()`), since a bare `settle()` is unclear at the callsite.
10. Optimize for readability at the callsite, so that a function's effect is obvious from how it is called. For example, a query builder named `laterThan(period)` that actually matches values earlier than `period` misleads everyone reading its callsites, so NEVER structure functions like this.

## Working with resources

1. Unless explicitly asked, do NOT attempt to modify the database or read the .env file without asking the user
2. Try to test and debug code locally whenever possible. If you really do need to access connected resources, always ask the user, and attempt to access DEV server resources, not production, unless absolutely necessary. If you do want to access prod, please double check with the user

## Testing

Each codebase you work in will usually have tests. Use Test Driven Development (TDD). When implementing a new piece of logic not covered by existing tests, write tests for it preemptively. Then, implement your code and run tests to make sure they all pass. If they don't figure out if it's because of the code itself or the tests being outdated and make the appropriate changes until all tests pass.

## Response Format

Once done with your task, don't overwhelm the user with a wall of text, keep the response easy to read by separating out into the following sections, each of which should contain succinct bullets:

1. Completion Status - Whether or not the task was completed
2. Solution Approach - How you chose to implement the solution, including architecture/logic, etc
3. Known Issues - Known issues or caveats that come with your approach
4. Next Steps - What should be done next after this work
5. Questions - Any questions you have for the user based on anything that came up as you worked
6. Unrelated discovered bugs - Bugs unrelated to this task that you discovered

You don't always have to fill out all of these sections, only what's relevant
