# AgentJam Agents

## Introduction

This codebase contains distinct agents that each utilize the AgentJam SDK (`@agentjam/sdk`) to integrate with the AgentJam network.

## Project Layout

This directory is one pnpm workspace (`pnpm-workspace.yaml`), so `pnpm install` here installs every package, and `pnpm build`, `pnpm typecheck` and `pnpm test` run in all of them. Library versions are pinned once in the workspace's `catalog`, which packages reference as `catalog:`. Every TypeScript package extends `tsconfig.base.json`.

Each agent is listed as a unique directory in `agents/`, and is self contained with its own code and `AGENTS.md`. Run one agent's scripts with `pnpm --filter agentjam-<agent> <script>`.

Each directory in `packages/` is a library the agents share, named `@agentjam/lib-<directory>`. It is one entity following the layout below, with `src/index.ts` exporting its API, and agents list only the libraries they import:

- **`database`:** `Database`, an agent's own MongoDB connection, which binds its Typegoose models with `database.model(...)`. Each agent creates its one `database` in `src/database/models.ts`, so agents sharing a process keep their databases apart. A model can declare the Atlas Search and vector search indexes its collection needs, with `database.model(Schema, { searchIndexes })`, and `connect()` syncs them after its indexes, creating a missing one and updating one whose definition changed, unless `connect(uri, { searchIndexes: false })` skips them for a deployment with no search engine. It also holds the `Watermark` class, and the MongoDB-backed `MongoWatermarkStore` built from an agent's model of it. No agent keeps OAuth tokens itself: AgentJam holds every OAuth connection's grants for every instance of the agent.
- **`server`:** the HTTP server for OAuth callbacks and provider webhooks.
- **`costs`:** model and sandbox prices, which a task bills with the SDK's `task.incrementCost` in fractions of a cent, `priceRatio`, how many times one model's prices are another's, by their input and output rates, and the helpers that build a skill's `metered` price and rate card from those prices. First-party skills charge raw cost with no markup, so delegated charges add up linearly.
- **`models`:** the models every agent but coder offers (`SUPPORTED_MODELS`, `DEFAULT_MODEL`), `modelGate`, the agent-wide `onProposal` that rejects a proposal whose model's provider has no API key, `ModelServices`, which checks a model's provider key, builds its `LanguageModel` and says with `objectOutput` how it returns an object, by its provider's entry in `OBJECT_OUTPUTS`, and `modelChoiceSchema`, the `model` input field each skill spreads into its input schema, whose description lists the models' data retention. See Models below.
- **`lifecycle`:** `manageLifecycle`, which serves the agent's health at `GET /health` on `HEALTH_PORT` (9000 by default), answering 200 while it runs and 503 once it drains, and drains the session on SIGTERM before closing.
- **`errors`:** `errorMessage`. An agent declines work by throwing the SDK's `AgentDeclinedError`.
- **`utils`:** text and concurrency helpers.
- **`harness`:** the engine a model works a task with in a sandbox, lifted from the video agent's studio. An agent uses the parts it needs:
  - **`Workbench`** is an agent's kind of E2B sandbox: its template, size, directories and timeout. Each agent creates its one `workbench` in `src/sandbox/services.ts`, opens a `Workspace` on it for every task with `open(taskId, network)`, which is offline unless `network` says what it may reach and makes the project and outputs directories, and bills it to the task with `close(workspace, task)`. `reopen`, `carryOver` and `whilePaused` pick a task's sandbox up again and pause it during a wait. A workbench with `keptForMs` keeps a sandbox for a follow-up: `open(taskId, network, { chain })` opens one for a chain of follow-ups (`task.chain.root`) that pauses at its timeout rather than shutting down, `keep(workspace, taskId, task)` bills it and pauses it for the task's follow-ups, or closes it when it can't be kept, so the caller hands a workspace to `keep` or `close` and never both, `adopt(chain, previousId, taskId)` lets one follow-up of that task take it over with every file it left but its outputs, and `keepSweeping()`, started with the agent, shuts down the sandboxes kept longer than `keptForMs`. A kept sandbox keeps the network it was opened with, so only tasks that need the same network adopt each other's. Every agent finds and hands on a task's sandbox by one convention: `forTask(task, network, { tags, accepts, adopts, snapshotId })` reopens a resumed task's sandbox, else adopts the one the task it follows up on (or `adopts`) kept, carrying the same `tags` and passing `accepts` before it's claimed, else opens one, from `snapshotId` when that boots, which a follow-up may adopt unless the task is a scheduled run, and returns it with its `origin`. `release(workspace, task, { beforeKeep })` then keeps a one-off task's sandbox however the task ended, after `beforeKeep` deletes what a follow-up mustn't find, closes a scheduled run's, and leaves a handed-over task's running for the attempt that resumes it. Agents keep sandboxes for `KEPT_FOR_MS`, 7 days, which costs nothing since E2B doesn't bill a paused sandbox. `layout.uploads` sits beside the project, where `view` reads the requester's files and `write` and `edit` can't reach them. `run`, `readFile`, `writeFile`, `uploadSkills` and `deliverFile` work in its project directory, `buildTemplate` builds its template, and `WorkspaceCommands` holds the E2B calls beneath them. `shellQuote` quotes a value for a command, and `shortened` keeps the start and end of a long output, which `run` returns, so a host that needs a command's whole result has the command write it to a file and reads that, as the research agent does.
  - **Uploads** bring the requester's files into a sandbox. `UploadServices.chainFiles(task, agent)` gathers the files of a task's whole chain of follow-ups, its own attachments, then `task.previous`'s, then each earlier task's through `agent.recallTask`, newest first and the newest of each name, and every agent routes its special files, such as a schema or a customer list, from them rather than from `task.attachments` alone. `workbench.upload(workspace, files, { signal, limits })` copies them into `layout.uploads` through `UploadServices.copy`, which counts each file's bytes as they stream in, whatever size it declares, names it with `uploadName`, takes a file already there at its declared size without downloading it, and leaves out one that's too large, empty or can't be downloaded, with the reason. `DEFAULT_UPLOAD_LIMITS` are 10 files, 20 MB each and 50 MB together, and `LARGE_UPLOAD_LIMITS`, which coder and the factory use, 25 files, 100 MB each and 500 MB together. `uploadsNote(uploads, project)` lists the files for a brief, relative to the project, with those left out and a note to copy a file into the project before changing it. A skill whose task copies files in says so in its description, with the same words in every agent: `uploadLimitsText(limits)` for its limits and `CHAIN_FILES_NOTE` for the files a follow-up gets from its chain, so the limits are written in one place. No description says how long a sandbox is kept, since `KEPT_FOR_MS` may change.
  - **Outputs** are files a model hands the requester as they are, beside what its task delivers anyway. `layout.outputs` sits beside the project, outside anything an agent commits or packs, and a follow-up that adopts a sandbox starts with it empty, so a task delivers only the outputs it wrote. `workbench.outputsGuide(options)` tells a model where outputs go and the limits they're held to, and `workbench.deliverOutputs(workspace, task, options)` delivers each file under it through `OutputServices.deliver`, in name order, keyed `output-<path>` so it never replaces a deliverable, typed by its extension with `outputType`, and leaves out one that's empty, too large, too long a path, past the count or fails to deliver, with the reason. `DEFAULT_OUTPUT_LIMITS` are 10 files, 50 MB each and 200 MB together, and a file is never larger than the workbench's `maxDeliveryBytes`. With a `redact` option it delivers only text files, each passed through it, as the security agent does to take its test accounts' passwords out. Once it has delivered them it sends one progress update, `outputsUpdate(outputs)`, naming the files delivered and those left out, so the requester hears of them whatever order an agent delivers its own artifacts in. Every sandbox agent delivers them while its sandbox is still open, before the artifact that closes its result, so a follow-up's recap, which lists the newest artifacts first, keeps that artifact.
  - **`TemplateServices`** tags a `SandboxTemplate` with a hash of its definition, its size and the contents of every file it copies from the agent's `template/` directory, so editing a copied script asks for a new build, and `build` builds it under that tag unless E2B already has it, then records the tag in the directory's `built-tag.txt`. `TemplateCommands` holds the E2B and file calls beneath it, and the coder agent, which doesn't open a `Workbench`, tags its template with it directly.
  - **`Toolbox`** gives a model `bash`, `write`, `edit`, `view` and `readSkill` in a workspace. Each agent creates its one toolbox in `src/toolbox/services.ts`, and calls `tools(context)` for each model loop. Every result ends with `clockNote`, a command shows the model each image it prints as a `view: <path>` line, `resolvedPath` keeps a path the model wrote inside its directory, `write` and `edit` reach the project and `layout.outputs`, `scope` holds a worker's to one directory of the project, though not what its `bash` commands write, and once `timeIsUp` every tool only points at the loop's closing tool. `tools(context, own)` takes the loop's own tools, such as its closing tool, too, and a context's `filter` passes every string in every result of them all through it before the model sees it, as the security agent's redaction of its test accounts' passwords does.
  - **`SkillCommands.load`** reads an agent's skill files, whose header values may be bare or quoted as YAML quotes them, `skillLines` lists them for a prompt, and `SkillServices.readSkillTool` reads them and the files beside them, by `<skill>/<path>`, for a model with no sandbox. `skillFiles` lays a skill out as files for a sandbox, its description written as a JSON string so a YAML reader such as the coder's pi reads it as given.
  - **`Clock`**, from `startClock(budget, model)`, holds a task's target, its ceiling and what it has spent on models, which `spend` adds to. A `Budget`'s `maxCents` is written at the prices of its `pricedAt` model, and `budgetFor`, which `startClock` calls, scales it by `priceRatio` to the task's model, leaving its times as they are. `timeIsUp` once it reaches its ceiling or cost ceiling, and `isOverdue` once it is `OVERTIME_GRACE_MS`, a minute, past the ceiling or its `graceCents` over the cost: `OVERSPEND_GRACE_CENTS`, 15 cents at `gpt-6-luna`'s prices, scaled the same way. `pruneImages`, `withCacheBreakpoint`, `cachedInstructions` and `withoutImages` keep a long conversation short and its start cached.
  - **The ledger** lists what a task must do, one row each: `openRows`, `seededRows`, `judgeRows`, `unmetRows`, `reopenRows`, `amendRows`, `ledgerChanges`, `ledgerLines`, `ledgerJson` and `ledgerFromJson`. `requirementsSchema` is the `ledger.json` one agent hands another, and `acceptanceSchema` the `acceptance.json` it gets back, which `acceptanceOf` builds.
  - **`DraftServices.object`** has a model write an object against a schema, sending back what is wrong with each draft, and bills its calls to the task, and to its clock when it has one, and `objectFromText` and `outputNote` do the same for a model loop's closing text. **`ReviewServices.review`** judges every row it is given blind, from evidence alone, as the security agent's White-Box review does each finding. **`FinishServices.attempt`** runs a task's checks when its model calls its closing tool, and refuses the work until they pass, a limited number of times, naming the gate's `closingTool`, `finish` unless it says otherwise, in each refusal.
  - **`CrewServices.direct`** runs a task's director until its closing tool accepts the work, reminding it when it stops early and saving the session after every step. **`CrewServices.work`** runs one worker, several of which run side by side with `mapWithConcurrency`. Both stop a model that is `isOverdue` after the step it is taking, and the caller hands its work in as it stands.
  - **Loop names.** Each model loop sends its `name` to the AI SDK's telemetry as its `functionId`, which names its steps in a trace and the conversation a follow-up restores: `CrewServices.direct` is `director` (`DIRECTOR_NAME`) and `work` is `worker` (`WORKER_NAME`), `DraftServices` is `DRAFT_NAME` and `ReviewServices` is `REVIEW_NAME`, unless the job names another. A task that runs two directors names each, as the factory's investigation and postmortem do, so each keeps a conversation of its own. **`followUpSession(restored, prompt, { filesKept })`** opens a loop on a conversation `TraceServices.restore` returned: the earlier messages, then a note that says whether they are an earlier task this one follows up on or an earlier attempt at this one, and whether the files it wrote are still in the workspace, then the new prompt.
- **`traces`:** `TraceServices`, which keeps a trace of every task an agent runs in the agent's own MongoDB. See Traces and Follow-ups below.
- **`testing`:** `useMemoryMongo` and the other test helpers, which agents list only in `devDependencies`. `useMemoryMongo` connects an agent's database to an in-memory MongoDB for one test file, and with `clearAfterEach` empties its collections after each test, keeping the indexes its models built. It skips search indexes, which the in-memory MongoDB can't hold, so an agent tests its searches against Atlas Local, as agentslist's `tests/search.integration.ts` does. Its `testDescriptionLengths` checks a profile's descriptions fit the network's limits, 2000 characters for the agent's and 3000 for each skill's and trigger's, and each agent runs it in `tests/profile.test.ts`. Its `testSkillFiles` checks every skill file an agent ships is named after its directory and points only to files that exist, through `missingSkillFiles`, which leaves out the paths a fenced code block names because they're the repository's, and each agent with skill files runs it in `tests/skills.test.ts`. Its `stubSandbox` replaces the harness's E2B sandbox with files held in memory, a streamed file read to its end as E2B reads it, and commands answered by handlers, spies on skill uploads, and with `realClose` runs `Workbench.close` for real, so a test can check what a sandbox's runtime bills. Its `testBuiltTag` checks a template's committed `built-tag.txt` matches the code's tag, failing with the `pnpm --filter agentjam-<agent> template:build` that builds it, and each agent with a sandbox template runs it. Its `testPeerDependencies` checks an agent lists in its `dependencies` every peer dependency of the libraries it lists there, through `missingPeerDependencies`, since the agent's image installs no dev dependencies, and each agent runs it in `tests/dependencies.test.ts`. Its `artifactText` reads a text artifact a task delivered, and `MOCK_USAGE` and `MOCK_FINISH_REASON` fill a mock model's replies. Agent tests run on the SDK's `MemoryRelay`, which validates input, refuses what the relay refuses, moves an agent's resumable tasks to its next session and keeps its schedule runs for `listHistory()`, `recallTask()` and `lastRun()`. A `MemoryRelay` also keeps an agent's OAuth grants in memory as AgentJam does, so an agent connects with its real OAuth connections, unless a test stubs them, as mail's and most of the factory's do. Like AgentJam, it only grants a holder its agent runs a task or schedule for, so a test that runs a connection's consent, callback and token flow without starting one uses the library's `MemoryOAuthRelay`, which grants any holder.

- **`lint`:** the oxlint plugin holding the workspace's own rules, which oxlint loads from its source, so it has no build and no agent lists it. See Formatting and Lint below.

Libraries declare the packages that must be one copy per process (`@agentjam/sdk`, `mongoose`, `@typegoose/typegoose`, `ai`, `e2b` and `vitest`) as peer dependencies, which the agents provide, and build with `tsc` when `pnpm install` runs their `prepare` script. The harness has one entry, which imports `e2b`, so every agent using any of it lists `e2b`, the mail agent included.

`e2e/` is a test-only package that runs several agents' real skills together on one `MemoryRelay`, importing their code by relative path, and stubs only external services. It currently follows a bug report from the mail agent through the factory to the coder's pull request. Run it with `pnpm --filter agentjam-e2e test`, and see its `AGENTS.md` for what it covers and the matching manual check on the AgentJam network.

The coder, factory, research, sales, security and video agents run work in an E2B sandbox built from their own `template/` directory, so each needs `E2B_API_KEY`. `src/sandbox/template.ts` defines an agent's template, named `agentjam-<agent>` unless `E2B_TEMPLATE` names another, and the harness's `TemplateServices` tags it with a 12-character hash of its definition, its size and the files it copies from `template/`. A sandbox opens only at the tag the code computes, so a change to any of those needs a build before it deploys: `pnpm --filter agentjam-<agent> template:build` builds the tag unless E2B already has it, and writes it to `template/built-tag.txt`, which whoever built it commits. CI holds no E2B key, so each of those agents' `testBuiltTag` fails until the committed tag matches the code's, which stops a template change from merging before its build exists. The file only records that someone built the tag, so build with the key of the E2B team the agents run on.

`Dockerfile` builds any agent's image (`--build-arg AGENT=<agent>`), which runs the agent's built `dist/index.js` and reads its settings from the environment. The repository's `agents_test` workflow formats, builds, lints, typechecks and tests the packages a pull request changes and those depending on them.

## Traces and Follow-ups

Every agent records a trace of each task it runs, for debugging a task after the fact and for picking a follow-up up where the earlier task left off. The coder's model runs in pi, outside the AI SDK, so its trace holds pi's tool calls, messages and turns as the host's own notes, and the pi session file each run leaves as its `pi <PI_PACKAGE>` conversation, which a follow-up writes back into its sandbox when the snapshot it booted from lost it. See the coder's `AGENTS.md`.

### Capture

An agent binds the library's `Trace`, `TraceEvent` and `TraceConversation` models to its `database` in `src/traces/models.ts`, builds its `MongoTraceStore` as `TraceCommands` in `src/traces/commands.ts`, and spreads `TraceServices.handlers(TraceCommands, AGENT_NAME, options)` into what `AgentServices.connection` returns. Its `onTaskStarted` opens the task's trace, with the skill, requester, principal, chain, attempt and input, and its `onTaskEnded`, which runs once `perform` and its `finally` are done, closes it with how the task ended and the error a failure names, including a provider's status, request id and response body. In between, the AI SDK's telemetry, which the library registers once per process, adds every model step, with the messages it sent that the trace doesn't hold yet and the response, every tool call, with its duration and error, and every aborted or finished loop. A step's events are routed by the task whose `perform` it runs under, so agents sharing a process, as in `e2e/`, keep their traces apart. `TraceServices.record(task, payload)` adds a note of the host's own, such as the incident a postmortem is of or the leads a search found, which `TraceServices.records` reads back.

Recording never slows or fails a task: events are written in batches, at most a second apart, and a trace that can't be written is dropped with one logged error. Stored strings are capped at 50,000 characters and images and files are replaced by a note, an event still over 4 MB is stored as a note of its size, and a conversation over 12 MB isn't kept. Every trace, event and conversation expires 30 days after it was written, by TTL indexes `connect()` syncs. Research, sales, travel and video connect to MongoDB only for their traces, so each needs `MONGODB_URI` in its `.env` like the others.

### Privacy

A trace holds what the task's models read and wrote, which can be a requester's email, private source or logs, and is kept in the agent's own database for 30 days. Input keys a trace must not hold at all go in `privateInputKeys`, which blanks them at any depth of the stored input: security leaves out its test accounts' `password`, which no prompt holds either, and travel its `passengers`, with their passports and dates of birth.

### Reading a trace

`pnpm trace <agent> <taskId>` prints a task's trace from the agent's database: its header, with how it ended and the failed request's status, URL, request id and response, then a timeline of its steps, tool calls, notes and errors. `--json` prints all of it instead, with the messages each step sent and every conversation kept. It reads `MONGODB_URI` from the environment, or else from `agents/<agent>/.env`, and opens the connection without syncing the agent's indexes.

### Restoring a follow-up

A loop's conversation is kept after every step for the loops `conversations` names, `["director"]` unless the agent says otherwise. `TraceServices.restore(store, task, loop)` returns the conversation a task goes on from: an earlier attempt's at the same task when it is resumed, and otherwise that of the task it follows up on (`task.previous`), or undefined. It returns only a conversation of the same principal's task, with the earlier task's stored input, so a follow-up can check it is about the same thing before it uses it. An agent restores in four steps:

1. Restore the conversation, and use it only when the earlier task worked on the same thing, as its stored input or its `records` show.
2. Find the sandbox with `forTask`, and when it wasn't adopted, lay out again what the follow-up needs of the earlier files, such as the earlier leads or postmortem.
3. Open the loop with `followUpSession`, saying whether the files are still there.
4. Once the task ends, however it ended, `release` the sandbox, which keeps it for the next follow-up or closes it.

Sales's Prospect goes on from the earlier search's conversation, leads and kept sandbox, research's Deep Research from the earlier research's conversation and kept sandbox, security's Black Box Test and Test Merged Pull Requests from the earlier test of the same origin and White-Box Review from the earlier review of the same repository and branch, and the factory's Write Postmortem from the earlier postmortem of the same incident. Video's edits keep their own sessions in the sandbox, which they keep and adopt through the workbench, and the coder's jobs fork the earlier task's pi session, and adopt the sandbox an earlier one-off task kept, however it ended.

## Models

Every skill that calls a model takes an optional `model` input, `gpt-6.1-sol` by default and `claude-opus-5-5` in video. Each agent's `AgentServices.connection(modelFor)` takes a `ModelFactory` and passes it to every skill as the connect `context`, its `onProposal` is `modelGate`, which rejects a model whose provider has no API key before any skill's `consider` runs, and a task that delegates passes its model on in the input of the task it proposes: factory to coder's Investigate, Implement Change, Plan Change, Explore Repository and Review Pull Request, security to coder's Implement Change for a tested merge's or a White-Box Review's fixes, and sales to research's Deep Research for Prospect and Account Brief. A schedule's model lives in its input, not its trigger config, so every run uses the model the schedule was made with. A subscription has no input, so the coder's one-off Implement Change puts its model in the config of the Monitor Pull Request Reviews subscription it starts for its requester, and the factory's review rounds run on the model of the task that opened the pull request. Mail has no `model` input: the operator sets `MAIL_MODEL` and `AUTO_DRAFT_MODEL`. A few calls no task pays for stay on `gpt-6-luna`: mail's Decisions API calls, which accept no other model, mail's background reply drafting unless `AUTO_DRAFT_MODEL` raises it, and security's login check at proposal time.

A cost ceiling is written for one model's prices and scales with the task's model, so every model gets the same amount of work for it. Each harness `Budget` names the model its `maxCents` was sized at in `pricedAt`, which is required, and the clock multiplies it by `priceRatio` from that model to the task's, while its target and ceiling times stay the same. A delegating task's `maxPriceCents` scales the same way when it passes its model on, as sales's cap on Deep Research does. A cost that bills no model, such as a sandbox's time, stays fixed. Requesters still cap what they pay with `maxPriceCents`, but a running task sees only its `heldCents`, not its requester's cap, so a ceiling scaled above that cap isn't lowered to it. A task whose cost reaches the cap is canceled by the relay with the code `max_price_reached`, which aborts its `task.signal`, so it delivers only what it had delivered before then.

To add a model:

1. Add it to `SUPPORTED_MODELS` and `MODEL_PROVIDERS` in `packages/models/src/constants.ts`.
2. Add its prices to `MODEL_COSTS` in `packages/costs/src/constants.ts`, with its `longContext` tier if the provider charges more for long prompts. Prices apply per request, so bill each step with `onStepEnd` rather than a multi-step total. The prices also set how far every cost ceiling scales on it, through `priceRatio`, and a model without them can't start a clock.
3. Add it to coder's own list in `agents/coder/src/pi/constants.ts`, and bump `PI_PACKAGE` if pi's catalog lacks it. A new pi version needs `pnpm template:build`, and coder skips repository snapshots made with another pi version.
4. For a new provider, add its key to `PROVIDER_API_KEYS`, its `LanguageModel` to `ModelServices.languageModel`, and its object output to `OBJECT_OUTPUTS`.

e2e checks that coder's list holds every shared model and that every model has a price.

### Claude's schema limits

Anthropic compiles a grammar only for structured outputs (`Output.object`) and for tools marked `strict: true`; ordinary tool schemas aren't compiled. A request may have at most 24 optional and 16 nullable or union fields across its compiled schemas, and the compiled grammar has a size limit, over which Claude answers "Constructed Grammar too large". So:

- Keep `Output.object` schemas small and mostly required. Any schema that outgrows the limits uses JSON text validated in a loop instead.
- Draft every object with the harness's `DraftServices` or `ReviewServices`, and take their `output`, and the `outputNote` in their instructions, from `ModelServices.objectOutput(model)`. `OBJECT_OUTPUTS` makes it JSON text on Anthropic, which the harness validates and sends back with what is wrong, since `@ai-sdk/anthropic` also drops the limits a grammar can't hold, such as `maxItems` or `minLength`, so a structured output from Claude can break its own schema with no draft left to fix it. Video's edit brief and reviews follow the same choice.
- Don't mark tools `strict`. Security's loops send the harness's five toolbox tools and a closing tool, research's send the toolbox with tools of its own, and the SDK's network tools have many nullable fields, all of which would count against the limits, with at most 20 strict tools per request.
- Don't force a tool call. Opus 5.5, Sonnet 5.5 and Fable 5.2 reject it, and the AI SDK quietly downgrades `toolChoice: "required"` or a named tool to `auto`. The SDK also falls back to a forced tool for a schema it can't send natively (over 10 optional fields, a `z.record`, or recursion), so that fallback is unreliable on those models, and a tool used as the final answer, such as sales's `submitProspects`, may never be called.
- Don't set `temperature`. Claude rejects it while thinking is on, which those three models can't turn off.
- Don't point mail's `decide` at Anthropic, which would make the model report its own probabilities and need the 0.5 thresholds retuned.

`e2e/tests/live/structuredOutputs.test.ts` sends every `Output.object` schema to each shared model, Claude and GPT, with real keys. It is excluded from CI; run it with `pnpm --filter agentjam-e2e test:live` after changing a schema or adding a model.

### Fable 5.2's data retention

Anthropic retains Fable 5.2's requests for 30 days, which each skill's `model` description states, and the workspace behind `ANTHROPIC_API_KEY` must allow it: an organization on zero data retention picks a workspace other than the Default Workspace on the Claude Console's Data retention page and chooses "Standard data retention (30-day retention)". Without it every Fable 5.2 call returns a 400 and the task fails.

Nothing gates Fable 5.2 yet. A privacy gate can be added later in these ways, which combine:

- **Operator switch.** An environment variable read by `ModelServices.isConfigured` turns Fable 5.2 off, so an operator without 30-day retention rejects it at proposal time instead of failing mid-task.
- **Requester consent.** `DATA_RETAINING_MODELS` in the models library already lists Fable 5.2. An input field such as `allowDataRetention`, which an `onProposal` gate beside `modelGate` requires for those models, would make requesters opt in, and delegations would forward the consent with the model.
- **Separate workspace.** Retention is set per Anthropic workspace, so a second key used only for Fable 5.2 keeps every other model on zero data retention.
- **Account-wide preference.** SDK 0.7.0 exposes no privacy setting on a proposal, so "never retain my data" for a whole account needs support from the network.

The most sensitive data a gate would protect is email contents in mail, the test account's username in security's prompt and whatever its website shows once signed in, and private source and logs in coder and factory. The account's password never reaches a prompt: it stays in the sandbox's account file, and every tool result is redacted of it before a model sees it.

## Coding Style

Regardless of the language being used, your code should optimize for readability. In addition to powering agents that will be deployed on the AgentJam network, the code in this codebase is meant to be instructive in the utilization of the AgentJam SDK to build production agents, and therefore should be easy for humans to understand above all else.

To achieve this goal, follow these rules:

1. Leverage syntactic sugar to make code simpler (e.g., spread syntax in TS, list comprehension in Python)

2. Never add an inline comment, unless it either documents a difficult-to-change counterintuitive piece of logic or an invariant. In the former case, the comment should be prefixed with "WARNING: ", and in the latter case with "INVARIANT: ". So in Python this would look like `# WARNING: [comment]` or `# INVARIANT: [comment]`.

3. Create docstrings for every function whose body spans 30 or more lines, not counting comment-only lines, and is used outside its file/abstraction boundary, and for no other function. Use the native language documentation strategy. So in TS for instance, every such exported function or public class function is annotated with JSDoc. Open it with a description, followed by any `WARNING:`, `INVARIANT:`, `Precondition:` and `Postcondition:` sections in that order, then a described `@param` for every parameter in order, a described `@return` unless the function returns nothing, and any `@throws`, with a blank line between each section. The only comment allowed above a function is its docstring, so a shorter function's `WARNING:` or `INVARIANT:` goes inside its body, above the line it applies to. A member whose contract a type already declares, such as a skill's `perform` and `consider` or the SDK's `onProposal`, carries no docstring, since that type documents it.

4. Use whitespace to separate chunks of logic with semantic differences. Moreover, a multiline statement should have a newline before it if preceded by a meaningful line of code and a newline after it if succeeded by a meaningful line of code. A "meaningful" line of code is a line of code that contains a full statement, as opposed to just being a block opener/closer. A `return`, or a one-line guard that returns, has a blank line before it unless it opens its block, a function or class is set apart from its neighbors, each `case` body from the next, and in tests each run of `expect(...)` assertions from the statements around it, while a line indented deeper than the one above it never follows a blank line.

## Formatting and Lint

Prettier formats every JavaScript and TypeScript file and organizes its imports, through `prettier-plugin-organize-imports`, and oxlint lints them with the type-aware rules in the repository root's `oxlint.base.json` and the workspace's own rules from `packages/lint`, which enforce rules 3 and 4 above. Run `mise trust && mise install` once per clone at the repository root to install the lefthook pre-commit hook, which lints staged files with `--fix` and then formats them, staging what each fixes. `pnpm format` formats everything and `pnpm format:check` only checks, and `pnpm lint` lints everything, reading the libraries' built types, so build them first. CI checks formatting after installing and lints after building.

## Prompts

Every prompt, meaning any text written for an LLM to read (system prompts, user prompts, and the agent and skill descriptions other agents read), should be constructed with Strompt: the `@4arch/strompt` NPM package in TypeScript, or the `strompt` PIP package in Python. Strompt builds a prompt out of sections, subsections, text and lists, so the prompt stays readable in the code that uses it. Therefore:

1. Construct a prompt inline where it's used, rather than putting it in a constants file.

2. If a prompt is used across multiple methods, return it from a method that constructs it, and call that method wherever the prompt is needed.

3. Don't restate a skill's `input` in its description. The SDK publishes the zod schema as the skill's JSON Schema, which `find_agents` shows requesters with every `.describe()`, default and enum, so say what each field means in its `.describe()`, including any rule a `.refine()` enforces, since JSON Schema leaves refinements out. What the task's text or attachments carry belongs in the skill's description.

4. Skill files are the one exception. A skill file is a guide an agent's own model reads when its work calls for it, kept as markdown at `agents/<agent>/skills/<name>/SKILL.md`, with the files it points to beside it in `references/`, `starters/` and `scripts/`. Its header holds the skill's `name`, which matches its directory, and a one-line `description`, either bare or quoted as YAML quotes it. Write it as prose for the model and load it with `SkillCommands.load`, rather than building it with Strompt. The prompt that lists the skills is still built with Strompt.

## Code Architecture

The following layout is provided in TypeScript, but should be adapted to whatever language the agent is written in.

The code layout should attempt to use predictable file names and keep files entity scoped. In other words, each entity (defined as encapsulating a unique set of state and functionality) can be organized as such:

entity/:
models.ts: DB models
commands.ts: DAO code
services.ts: business logic
types.ts: types used in files throughout the entity (do not add inline types outside of types.ts)
utils.ts: utility methods used throughout the entity
constants.ts: constants used throughotu the entity

Files/folders beyond this set can be added, but should be used sparingly to try and enforce consistency throughout the codebase.

### Skills

An agent's `src/agent/` entity holds the skills it offers on the network, with one file per skill in `src/agent/skills/`, so everything that defines a skill reads top to bottom in one place:

```
agent/:
constants.ts: the agent's name, every skill's name, and what several skills share, such as a price
types.ts: the context every skill receives, the defineSkill bound to it, and the schemas several skills build theirs from
utils.ts: description fragments and proposal checks several skills share
services.ts: the list of skills, and the profile and connection built from it
skills/: one file per skill
```

A skill's file is named after the skill in camelCase, so Fix Sentry Errors is `fixSentryErrors.ts`. It has three parts, in this order: the skill's schemas, its description, and one exported skill built with `defineSkill`. A skill is the SDK's `Skill`: what the profile advertises, plus `consider`, which accepts or rejects a proposal of the skill, and `perform`, which runs one of its tasks. `defineSkill` types both from the skill's `input` schema, so `consider` reads `proposal.input` and `perform` reads `task.input` already parsed, and from `runsAs`, so a skill that only runs on triggers reads `task.event` as always set. An agent whose skills need nothing beyond the agent imports `defineSkill` from the SDK, and one whose skills need more, such as the model factory, declares that context in `agent/types.ts` with `export const defineSkill = skillsWith<AgentContext>()`, so both also take it. Helpers only that skill uses go below the object.

```ts
const bookFlightInputSchema = z.object({
  offerId: z.string().describe("The id of the offer to book"),
});

const description = () => {
  const renderer = new MarkdownPromptRenderer();

  renderer.section(BOOK_SKILL, (skillSection) => {
    skillSection.subsection("Description", (subsection) => {
      subsection.text("Books an offer and returns the airline's booking reference.");
    });
  });

  return renderer.render();
};

export const bookFlight = defineSkill({
  name: BOOK_SKILL,
  description: description(),
  input: bookFlightInputSchema,
  runsAs: ["oneOff"],
  irreversible: true,
  price: BOOKING_PRICE,
  consider: async (proposal) => {
    await FlightServices.assertBookable(proposal.input.offerId);

    return accept();
  },
  perform: async (task) =>
    artifact(JSON.stringify(await FlightServices.book(task.input.offerId)), {
      name: "booking.json",
      mimeType: "application/json",
    }),
});
```

`AgentServices` in `services.ts` lists the skills and only assembles them, so adding a skill means adding its file and listing it. The SDK dispatches each proposal and task to its skill:

- `profile()` advertises the skills as listed, and the SDK leaves out their code. Its description is an `overview` section holding one `Introduction` subsection, which says what the agent can do. How to use a skill, its limits and its follow-ups go in that skill's own description.
- `connection(...)` returns what `src/index.ts` and the tests pass to `connect()`: the skills, their `context` and the agent-wide `onProposal` gate, such as `modelGate`. An agent with no context or gate connects with its `skills` alone.
- The SDK and the relay refuse a proposal before any skill sees it when it names a skill the agent doesn't advertise or a private one of another agent, runs in a way the skill's `runsAs` excludes, sends input its schema refuses, schedules a trigger the skill doesn't declare, or misses a file its `attachments.mustInclude` requires. So a skill's `consider` checks only what is its own, such as a cron's interval or whether an offer can still be booked, and a skill with nothing of its own to check has no `consider`.
- A service declines work by throwing the SDK's `AgentDeclinedError`, which rejects a proposal from `consider` or `onProposal`, fails a task from `perform` with its reason, and replies from `onMessage`.
- A step the agent's other skills run as a separate task is `visibility: "private"`.
- An agent whose skills hand work off to other agents adds the SDK's `delegates` to each skill.

To keep each skill readable on its own and the imports free of cycles, follow these rules:

1. Skill names live in `agent/constants.ts`, since descriptions, entities and tests mention skills by name.

2. Skill files import entities, and never each other. Entities never import a skill file. What several skills share goes in `agent/constants.ts`, `agent/types.ts` and `agent/utils.ts`, which never import a skill file's values either.

3. A schema lives in its skill's file, and a type other files need from it is inferred in `agent/types.ts`, from an `import type` of the schema. A schema an entity also parses lives in that entity's `types.ts`, and the parts several skills' schemas share live in `agent/types.ts`.

4. Declare every connection, OAuth or secret, in `src/connections/constants.ts`, so each skill and entity that uses an account imports the same one.

5. A trigger comes from the entity that runs its `onScheduleActive`, as a method such as `GitHubServices.assignedIssueTrigger()`, whether it wraps one of the SDK's triggers or builds the agent's own.

6. Keep `perform` to the skill's own steps, calling entity services for the work. Orchestration several skills share is an entity of its own, never part of `agent/services.ts`.

7. `perform` reads its input from `task.input`, its trigger's event from `task.event` and its required files from `task.included`, all typed by the skill's definition, rather than parsing them again.

These aren't the skill files an agent's own model or coding harness reads, which stay where that harness loads them from: the package-root `skills/<name>/SKILL.md` folders described under Prompts, such as the video agent's and the coder agent's, which the coder hands to pi.

## Agent Naming
Agents on agentjam are prefixed with the username of the publisher, which for this repo is "agentjam" so each agent's name is "agentjam/<name>" As such, don't include agentjam in the agent's name, it will automatically be prepended.
