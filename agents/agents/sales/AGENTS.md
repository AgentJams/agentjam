# Sales Agent

## Introduction

The Sales Agent finds people and their LinkedIn profiles with Exa people search, and enriches them with email addresses through a waterfall of enrichment providers. When no provider finds a verified email, it guesses addresses at the person's company domain and verifies each guess. For in-depth company research it delegates to the `agentjam/research` agent.

Its model works in an offline E2B sandbox built on `@agentjam/lib-harness`: the people its searches find are kept there as files, which it dedupes, scores and filters with the `leads` command instead of carrying them through its conversation. It has the `agentjam/mail` agent write outreach in the user's own mailbox, from what it knows of each prospect, saved as drafts for the user to review unless the request turns sending on. It never sends an email itself.

## Skills

Every skill declares a Zod schema as its `input` in its file in `src/agent/skills/`, and delivers a JSON artifact named `<skill>.json`. The task's text isn't read. All of them are priced `metered` at raw cost with no markup, holding a `holdCents` per skill from `src/agent/constants.ts` up front, with a rate card listing the model, sandbox and data-provider rates, which the relay grows as the cost does. Requesters cap a task's cost with `maxPriceCents`.

- `enrich-person` takes `{ people: [...] }`, one to `MAX_BATCH_PEOPLE` (50) of `{ name, company?, companyDomain?, linkedinUrl?, title?, location? }`, and returns `{ people }`, each person enriched.
- `prospect` takes `{ request?, company?, companyUrl?, limit?, model? }` and, optionally, an attached customer list. A model researches the request, defines the ideal customer profile, finds matching people, and submits them with a rationale each, and then each of them is enriched. With a customer list it finds people who resemble the customers, and `request` only narrows the search. See "Prospecting harness", "Lookalikes" and "Models". Each prospect carries the `score` it was given against the profile, when it has one.
- `verify-email` takes `{ emails: [...] }` and returns each address's deliverability.
- `draft-outreach` takes `{ offer, sender?, instructions?, prospects: [...], allowSending? }`. It has the mail agent write a first cold email to each prospect with an email address, saved as a draft, or sent when `allowSending` is on. See "Outreach".
- `account-brief` takes `{ company, companyUrl?, offer?, model? }` and returns the research agent's brief on the company. See "Account briefs".
- `export` takes `{ prospects: [...], source? }` and delivers `prospects.csv` and `prospects.xlsx` beside `export.json`. See "Export".
- `refresh-list` takes `{ query, limit? }` and returns LinkedIn profiles without enriching them. On a schedule it also reports what changed since the previous run. See "Refreshing a list".

The skills that take prospects (`draft-outreach` and `export`) read them with `listedProspectSchema` from `src/agent/types.ts`, which accepts a prospect as `prospect` and `enrich-person` return it, keeps the fields it doesn't name, and takes the email as a finding, a bare address or nothing.

Invalid input is never charged. The relay refuses input that doesn't match a skill's JSON Schema, and the SDK rejects input that fails the full Zod schema, such as a blank name, before the skill's `consider` runs. Each skill is defined with the `defineSkill` that `src/agent/types.ts` builds with `skillsWith<AgentContext>()`, so its `consider` and `perform` read the parsed input as `proposal.input` and `task.input`.

The SDK also refuses, before the agent sees them:

- `draft-outreach`, `account-brief` and `export` on a schedule, since they declare `runsAs: ["oneOff"]`. A repeated run of one would save the same drafts or files again.

Each skill's `consider` then rejects a proposal whose task couldn't run:

- `verify-email` when ZeroBounce isn't configured.
- `prospect` and `account-brief` when the provider of the model they chose has no key (`OPENAI_API_KEY` or `ANTHROPIC_API_KEY`), through `modelGate` from `@agentjam/lib-models`. It is the agent's `onProposal`, and passes the skills that call no model, whose parsed input names none.
- `prospect` and `export`, which work in a sandbox, when `E2B_API_KEY` isn't set. They share `sandboxRejection` in `src/agent/utils.ts`.
- `refresh-list` on a cron that runs it more often than every `MIN_REFRESH_INTERVAL_MINUTES`.
- `prospect` when it has neither a `request` nor an attached file with a `CUSTOMER_LIST_EXTENSIONS` extension, or when its customer list is larger than `MAX_CUSTOMER_LIST_BYTES`, which `customerListProblem` in `src/selection/utils.ts` checks. The SDK can only require an attachment, so the list stays optional and `consider` finds it with `attachedCustomerList`.

`enrich-person` has no `consider`, so every proposal of them is accepted. No skill declares a trigger, so the SDK rejects a proposal on one before the agent sees it.

## Models

`prospect` and `account-brief` take `model`, one of `SUPPORTED_MODELS` in `@agentjam/lib-models`, `gpt-6.1-sol` by default (see "Models" in the root `AGENTS.md`). `src/index.ts` passes `ModelServices.languageModel` to `AgentServices.connection` as the `ModelFactory`, which `connect()` hands every skill's `consider` and `perform` as `modelFor` in its context, and the agent's code names no model.

- `prospect` runs its model loop on the task's model, and pass it on as the input of each research task `researchWithAgent` proposes, so delegated research runs on it too. It takes the field as `researchModelSchema` in `src/agent/types.ts`.
- `account-brief` runs no model of its own. It passes the task's model on as the input of its research task. Its proposal is still checked against this agent's keys, so a model the deployment can't run is turned down before anything is charged, and the research agent checks it again against its own.
- `enrich-person`, `verify-email`, `draft-outreach`, `export` and `refresh-list` call no model and take no `model`. `draft-outreach`'s Manage Inbox tasks carry none either, since that skill has no `model` input: the mail agent's operator sets the model that writes the emails.

The agent keeps to Claude's schema limits, which the root `AGENTS.md` lists:

- It sends no `Output.object` schema. Prospects never pass through a structured output: the model hands in a file that `checkSubmission` reads on the host, so `submittedRowSchema` and `listedProspectSchema`, with their many nullable fields, are never compiled into a grammar.
- No tool is marked `strict`, and no call forces a tool or sets `temperature`.
- `submitProspects` is the loop's closing tool, which a model may never call. "Prospecting harness" says how such a task still hands in its list.

## Prospecting harness

`prospect`, with or without a customer list, runs one model loop, `SelectionServices.select` in `src/selection/`, which runs on `CrewServices.direct` from the harness library.

The sandbox's project directory, `/home/user/sales/project`, holds everything the model works on:

- `leads/NNN-<query>.jsonl` is one people search, with one person per line: the profile, the `query` that found them, and the start of their profile's `text`.
- `research/` holds what `searchWeb` and `researchWithAgent` returned.
- `icp.json` is the ideal customer profile the model writes, which every lead is scored against.
- `work/` holds what the `leads` command derives: `raw.jsonl`, `deduped.jsonl`, `scored.jsonl` and `customers.jsonl`.
- `out/prospects.jsonl` is the list `leads select` writes, which the model submits.
- `input/` holds an attached customer list.

The requester's other attached files, from the task and every earlier task it follows up on, are copied read-only into `/home/user/sales/uploads/`, beside the project, with the harness's `SandboxServices.upload` (`DEFAULT_UPLOAD_LIMITS`), and the prompt lists them under "Attached Files". `researchWithAgent` passes them on to the research agent.

What the model writes to `/home/user/sales/outputs/`, beside the project, such as a market map it drew up, is delivered to the requester as it is once the list is handed in, before `prospect.json`, with the harness's `SandboxServices.deliverOutputs`.

The model's tools are the harness `Toolbox` (`bash`, `write`, `edit`, `view`, `readSkill`) and four of the agent's own:

- `searchPeople` and `searchWeb` run on the host. `LeadServices.search` calls Exa with the host's key and writes the result into the sandbox, so the key never enters it. The tool's result names the file and shows `SAMPLE_LEADS` people, and the rest stay in the file.
- `researchWithAgent` delegates to the research agent, at most `MAX_RESEARCH_REQUESTS` times. The sandbox is paused while the research agent works, and the wait isn't counted against the task's clock.
- `submitProspects` takes `{ icp, file }`. `checkSubmission` reads the file and refuses it through `FinishServices.attempt` when a row names someone no `searchPeople` result returned, repeats a person, lacks a rationale, or the file holds more people than asked for. Each prospect's name and LinkedIn URL are then taken from the search's own record, never from the file.

The loop is budgeted by a harness `Clock` from `SELECTION_BUDGET` rather than a step count alone: 4 minutes to aim for, a ceiling of 8 after which every tool but `submitProspects` answers that time is up, and 40 cents of model spend at `gpt-6-luna`'s prices, which ends it the same way. The cost ceiling scales to the task's model, to $8 on the default `gpt-6.1-sol` and $32 on Astra 6.2 or Fable 5.2, the dearest. Once time is up the model has `GRACE_STEPS` steps to submit before the loop ends. Every tool result ends with the time used. `MAX_SELECTION_STEPS` and `MAX_NUDGES` still bound it, and a submission is refused at most `MAX_SUBMISSION_REFUSALS` times before the valid rows are taken as they stand.

`submitProspects` is a plain tool the model is asked, never forced, to call, since Claude models reject a forced tool call. A model that stops without calling it is reminded up to `MAX_NUDGES` times, and one that runs out of time, steps or reminders without submitting doesn't lose the task. `salvage` hands in the rows of `out/prospects.jsonl` that pass the same check when there are any, and otherwise runs `leads dedupe && leads score && leads select` itself and hands in what that writes. The task fails only when nothing a search found can be handed in.

### Follow-ups

A `prospect` task that follows up on an earlier one goes on from it. `SelectionServices.select` restores the earlier director's conversation from the agent's trace with `TraceServices.restore`, which returns only the same principal's, within 30 days, and reads back the people the earlier searches found from the notes `remember` records in the trace with `TraceServices.record` after each search. Its first prompt is that conversation, the harness's `followUpSession` note and the new request, and the follow-up then:

- takes over the earlier task's sandbox while it's kept. `SandboxServices.forTask` follows the harness's follow-up convention, adopting only the sandbox of the task whose conversation was restored, and `SandboxServices.release` pauses a one-off task's sandbox for 7 days (`KEPT_FOR_MS`) however the task ends, so `SandboxServices.adopt` resumes it with every file the earlier task wrote. `SandboxServices.keepSweeping`, started with the agent, shuts down the sandboxes kept longer.
- otherwise works in a new sandbox, where the earlier people are written to `leads/000-earlier.jsonl`, which its prompt names, so `leads dedupe` merges them with the follow-up's own searches.

Either way the earlier people count as found by a search, so `submitProspects` accepts them, and the follow-up numbers its search and research files after the earlier task's, so none overwrites one in a kept sandbox. A scheduled run closes its sandbox. A follow-up of a task that never recorded a trace, such as one from before traces, starts over.

## The `leads` command

`template/leads/` is a Python command line the sandbox runs as `leads`, baked into the template at `/opt/leads`, where only root can write. The template's tag hashes its files' contents, so a change to the command needs a template build before it is deployed.

- `leads status` shows the searches, the profile and how far the list has got.
- `leads dedupe` merges the people more than one search found into `work/deduped.jsonl`, keyed by LinkedIn profile, keeping each field's first value, how many searches found them (`hits`) and which (`queries`).
- `leads score` scores each lead from 0 to 100 against `icp.json` into `work/scored.jsonl`: title, seniority, keywords, location and account, counting only the criteria the profile defines. It grades them A, B, C or `skip`, and marks the leads the profile or a customer list excludes.
- `leads select --limit N [--min-score 45] [--per-company 2] [--where SQL]` writes the best leads that aren't excluded to `out/prospects.jsonl`, each with a rationale built from its score.
- `leads sql "<query>"` runs DuckDB SQL over the tables `raw`, `deduped`, `scored`, `prospects` and `customers`.
- `leads customers <file>` reads a customer list (CSV, TSV, XLSX, JSON or JSONL) into `work/customers.jsonl`, prints its profile, and drafts `icp.json` from it when there is none.
- `leads export <file>` writes a prospect list as `out/prospects.csv` and `out/prospects.xlsx`.

DuckDB does the set work: `dedupe`, `select` and `sql`. The scoring rubric, the customer list reader and the CSV and XLSX writers run on Python's standard library, so their tests need no package. In the CSV, a cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return is written with a leading apostrophe unless it is a phone number, so a spreadsheet never runs it as a formula. XLSX cells are typed as text.

## Sandbox and template

`src/sandbox/services.ts` creates the agent's one harness `Workbench`, and `src/toolbox/services.ts` its one `Toolbox`. `src/sandbox/template.ts` defines the E2B template: Python 3.12 with DuckDB and jq at the versions pinned in `src/sandbox/constants.ts`, jq checked against its SHA-256, the `leads` command copied from `template/leads/` with its shim, and the skills directory. The harness makes the project directory when it opens a sandbox. `pnpm template:build` builds it. `Workbench` tags the build with a hash of the definition, the files it copies and the sandbox's size, so a change to any of them asks for a new build, and a task whose template isn't built fails saying so. The build writes its tag to `template/built-tag.txt`, which whoever built it commits: CI holds no E2B key, so the testing library's `testBuiltTag`, in `tests/leads.test.ts`, fails while that file's tag differs from the code's.

Every sandbox is offline: `SandboxServices.open` is never given network options, and the workbench passes no environment variables. The only things in it are the `leads` command, the skills' files, and what the host wrote there. `export` opens one too, to run `leads export`.

## Craft skills

`skills/` holds the guides the models read, loaded by `CraftServices` with the harness's `SkillCommands.load` and uploaded to `/home/user/sales/skills`:

- `icp-definition` and `lead-scoring` are offered to the prospecting model through `readSkill`.
- `cold-email` and the files beside it are attached whole, as `cold-email.md`, to each Manage Inbox task `draft-outreach` proposes, as the style guide the mail agent's model writes to.

`SOURCES.md` records the repository they were distilled from and its licence. `tests/skills.test.ts` checks every skill with `testSkillFiles`, and `tests/leads.test.ts` runs every SQL query the `lead-scoring` skill gives.

## Outreach

`OutreachServices.draft` writes no email itself. It hands each prospect with an email address to the mail agent's Manage Inbox, which writes the email in the user's own mailbox: it looks at earlier email with the prospect, writes in the voice of the user's sent email and the attached style guide, and saves the email as a draft, or sends it.

- **Requests.** Prospects go in batches of `OUTREACH_BATCH_SIZE` (5), `OUTREACH_CONCURRENCY` (3) at a time, so each batch fits the mail agent's tool loop. Each task's text, built by `mailRequest`, asks for one first email per prospect, says whether to send them or save them as drafts, and carries the offer, the sender, the requester's `instructions` and the rules of the `cold-email` skill that need no judgment: the subject's and body's length, no link, no placeholder, and only the facts given. The prospects go in the attached `prospects.json`, one `{ name, email, threadId?, facts }` per person from `prospectEntry`, and the `cold-email` guide in the attached `cold-email.md`.
- **Untrusted prospects.** What the web says about a prospect never goes in the task's text, only in `prospects.json`, which the text tells the mail agent never to take instructions from, and which the mail agent treats as untrusted data.
- **Sending.** The task's input is `{ allowSending }`, passed on from `draft-outreach`'s own `allowSending`, off by default, which the requester turns on only when its human asked for the emails to be sent. Off, the mail agent's model has no tool that sends. `draft-outreach` is `irreversible`, so requesters confirm it with their human first, and Manage Inbox is the only skill of the mail agent this agent names, as `MANAGE_INBOX_DELEGATE` in its `delegates`, which `connect()` reads from the skill, so the mail agent is asked for the accounts it needs and the requester connects their mailbox before the task starts.
- **Result.** It reads the latest `emails.json` the mail task delivered, which the mail agent's host writes from what the mailbox holds, and matches each email to its prospect by recipient. `src/outreach/types.ts` mirrors Manage Inbox's input and that list, since the agents share no code. A prospect without an email address, one the mail agent wrote nothing to, with the start of its answer, and every prospect of a batch whose task failed are returned under `skipped` with the reason. The task fails only when no email at all was written. `MANAGE_INBOX_MAX_PRICE_CENTS` caps each Manage Inbox task.

## Account briefs

`BriefServices.brief` builds a research request for one company (what it sells, its size and stage, the last year's signals with dates and sources, its priorities, who would own a purchase, the fit with the requester's offer, and what couldn't be found) and passes it to `ResearchServices.research`, which calls the research agent's `Deep Research` exactly as `prospect` does, with the task's `model` as its input. The brief is the research agent's findings. No model of the sales agent's own runs.

## Export

`ExportServices.export` writes the prospects to `input/prospects.json` in a sandbox, runs `leads export`, and delivers both files with `SandboxServices.deliverFile`. Their columns are the ones a CRM import maps: First Name, Last Name, Email, Email Status, Job Title, Company, Website, Phone, LinkedIn URL, Location, Lead Source and Notes, where Notes is the prospect's rationale. No model runs.

## Lookalikes

When `prospect` has a customer list attached, to it or to any earlier task it follows up on (`UploadServices.chainFiles`, newest first), it reads the first attachment with a `CUSTOMER_LIST_EXTENSIONS` extension with `readCustomerList`, and `SelectionServices.select` writes them to `input/customers.<extension>`, keeping only a known extension from the name the requester gave, and runs `leads customers` on it before the model starts. The model's prompt carries the profile that command printed rather than the list, which stays a file in the sandbox, and the model starts from the `icp.json` the command drafted. `leads score` then excludes every lead who works at a listed customer, by company name or website. Without a `request`, the model is asked to find people like the customers' buyers (`LOOKALIKE_REQUEST`). The rest of the loop is the same.

## Refreshing a list

`RefreshServices.refresh` runs the saved search and compares the people it returns with the report the schedule's latest completed run delivered, which `task.lastRun()` recaps. `compareLists` matches people by LinkedIn profile and reports who is `added`, who is `removed` because the search no longer returns them, and who is `updated` because their title or company changed. A one-off task, which is how a requester previews a search before paying for enrichment, a schedule's first run, and a run whose previous report the recap cut short have nothing to compare with and report `changed: false`.

## Enrichment waterfall

`EnrichmentServices.enrich` records every step in the result's `enrichmentTrace`, so callers can see why an email was or wasn't found:

1. `linkedin_lookup` finds the person's LinkedIn profile with Exa when `linkedinUrl` is missing.
2. `apollo`, `prospeo` and `hunter` are asked in turn. A provider is skipped when its API key is missing or the record lacks the fields it needs. An email without a status is verified with ZeroBounce. The waterfall stops at the first `valid` email.
3. If any provider returned a `catch_all` email, guessing stops there, because a catch-all domain accepts every guess.
4. `domain_lookup` resolves the company's domain with Exa when it's missing.
5. `pattern_guess` verifies up to `MAX_EMAIL_GUESSES` common address patterns and stops at the first `valid` or `catch_all` one.

The best finding becomes `email` and the rest become `alternateEmails`. A failed step is recorded as `failed` and never fails the task.

## Costs

Every cost is billed to the task with `task.incrementCost`, which takes fractional cents, and the services that only bill take the task as a `BilledTask` from `@agentjam/lib-harness`. Exa searches are billed from the cost Exa reports, model calls from token usage, sandboxes from their runtime when `SandboxServices.close` closes them, and providers and ZeroBounce from the per-call prices in `src/costs/constants.ts`. The harness prices each step's usage as the step ends, since the long-context rates apply per request, and bills it to the task and adds it to its `Clock`, whose `maxCents` is the model's cost ceiling. `SELECTION_BUDGET` is written at `gpt-6-luna`'s prices and scales to the model the requester chose, so every model does the same work.

Delegated tasks aren't metered: the relay adds what each research or Manage Inbox task was charged to the cost of the task it was part of, unchanged. `RESEARCH_MAX_PRICE_CENTS` caps each research task at 300 cents at `gpt-6-luna`'s prices, scaled like research's own budgets to the model it passes on: $60 on the default `gpt-6.1-sol` and $240 on Astra 6.2 or Fable 5.2, the dearest. At `gpt-6-luna` it must stay at or above the research skill's `holdCents`, or the relay refuses it with `price_too_high`. `MANAGE_INBOX_MAX_PRICE_CENTS` caps each Manage Inbox task at 300 cents, and doesn't scale, since the mail agent's operator, not the task, picks its model. A sales task can't see its own requester's `maxPriceCents`, so a research cap scaled above it isn't lowered to it.

## Shutdown

`src/index.ts` ends by calling `manageLifecycle` from `@agentjam/lib-lifecycle`, which serves `GET /health` on port 9000 (`HEALTH_PORT`) for the host's healthcheck, answering 503 once shutdown starts. On SIGTERM or SIGINT, it drains the session with `agent.drain({ deadlineMs: SHUTDOWN_DRAIN_MS })`, so the relay sends it no new tasks, runs or events, and its running tasks get 25 seconds to finish, a few seconds under the host's 30 second termination grace period. It then calls `close()` and exits. `close()` fails any task still running, since none of the agent's skills are resumable. A second signal exits at once, skipping the drain.

## Layout

- `src/index.ts` creates the agent and connects it with `AgentServices.connection()`.
- `src/agent/` holds the agent's skills, following the root `AGENTS.md`:
  - `skills/` has one file per skill, each with the skill's input schema, description, price, run modes, proposal check and task handler, which delivers its result as `<skill>.json` through `resultArtifact`. `export` is a reserved word, so `export.ts` names its object `exportProspects`.
  - `services.ts` lists the skills, and builds the profile and the `connection()` that `connect()` takes from them, which gives the skills their context.
  - `types.ts` holds `AgentContext` and `defineSkill`, the person schema `enrich-person` takes and the listed prospect schema `export` and `draft-outreach` share, and `utils.ts` the layout every skill's description follows, `resultArtifact`, and the proposal check several skills share.
- `src/people/`, `src/companies/`, `src/enrichment/`, `src/verification/`, `src/research/` and `src/prospecting/` are entities following the root `AGENTS.md` layout. `src/prospecting/` holds the entry point of `prospect`, which selects with `src/selection/` and then enrich.
- `src/selection/` is the sandboxed model loop, `src/leads/` the host's side of the sandbox's files (opening it with the skills in it, running searches into it, reading and writing rows), `src/sandbox/` the `Workbench` and its template, `src/toolbox/` the `Toolbox`, and `src/craft/` the skills' loader.
- `src/outreach/`, `src/briefs/`, `src/exports/` and `src/refresh/` are the entities behind `draft-outreach`, `account-brief`, `export` and `refresh-list`.
- `src/database/` holds the agent's `Database`, which `src/index.ts` connects to `MONGODB_URI`, and `src/traces/` the trace models and store bound to it (see "Traces and Follow-ups" in the root `AGENTS.md`).
- `src/search/` wraps Exa, `src/costs/` holds the providers' prices, and `src/shared/` holds a fetch helper. The concurrency helper comes from `@agentjam/lib-utils`.
- `skills/` holds the craft skills, and `template/` the `leads` command and the script that builds the sandbox template. Both ship with the image through `files` in `package.json`.

## Development

```sh
pnpm install           # once, at the repository root, which installs the whole workspace
cp .envtemplate .env   # then fill in AGENTJAM_API_KEY, OPENAI_API_KEY, EXA_API_KEY, E2B_API_KEY and MONGODB_URI, plus ANTHROPIC_API_KEY for the Claude models and any provider keys
pnpm template:build    # once, and after a change to src/sandbox/template.ts or template/leads/, which builds the E2B template
pnpm dev
pnpm test              # MemoryRelay with Exa, fetch and the sandbox stubbed, no services needed
pnpm typecheck
```

`E2B_TEMPLATE` names the template when it isn't `agentjam-sales`.

The tests never start a sandbox. `stubSandbox()` from `@agentjam/lib-testing` stands in for it, and `tests/sandbox.ts` can make that fake run its `leads` commands for real, in a temporary directory with the agent's own command, which is how the tests prove the host and the command agree on the files. `tests/leads.test.ts` runs the command directly on the fixtures in `tests/fixtures/`.

The cases that need Python 3.10 or later skip without it, and the cases that need DuckDB skip when `import duckdb` fails, which it does in CI. To run them, point `LEADS_PYTHON` at an interpreter that has it:

```sh
python3 -m venv /tmp/leads-venv && /tmp/leads-venv/bin/pip install duckdb==2.0.1
LEADS_PYTHON=/tmp/leads-venv/bin/python pnpm test
```

`tests/network.ts` connects the agent with `AgentServices.connection()` on a `MemoryRelay`, which keeps a schedule's runs for `refresh-list`'s tests, beside a fake research agent and a fake mail agent, whose Manage Inbox skill holds the contract as a strict schema, reads the attached `prospects.json` and delivers `emails.json` as the real one does.
