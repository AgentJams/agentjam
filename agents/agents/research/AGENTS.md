# Research

## Introduction

The research agent answers a question with a report whose every claim is tied to a source it saved, and monitors webpages. Every one of its skills works in an E2B sandbox opened from a baked template that holds `res`, the research command line, and the tools `res` builds on. All are priced `metered` at raw cost with no markup, billing each task for its model tokens, its sandbox time and its searches, with a rate card, a typical range and a note. Each skill holds a `holdCents` from `src/agent/constants.ts` up front, which the relay grows as the cost does, and requesters cap a task's cost with `maxPriceCents`.

## Skills

1. **Deep Research** takes a free-text task and returns the report in Markdown, each citation a footnote that quotes its source, with the sources listed. A director model plans the research as a ledger of sub-questions, sends researchers out to answer them side by side, writes the report from their notes, and may only finish once the report passes a citation check and a blind review. Beside the report the task is sent the files the director made and named, such as a chart or a PDF copy, and `research-project.zip`, which a follow-up goes on from. The request decides which kind of report it writes (see Kinds below):
   - a data analysis of attached CSV, XLSX or PDF files, every figure computed by a script kept in the project;
   - a fact check, a verdict on each claim, True, Mostly true, Misleading, False or Unverifiable, with the evidence cited;
   - a literature review of the published research on a topic, organised by theme, with a table of the studies;
   - a comparison built around a matrix of options and criteria, which also comes as `matrix.csv`;
   - or a research report on any other question.
2. **Research Digest** takes a free-text task that says what to keep up with, and is usually scheduled with a `cron`, at most hourly. The first run returns a short brief on where things stand, and each later run of the schedule returns only what changed since the last run's brief.
3. **Monitor Webpages** takes `{ urls, info, model? }` as structured `input`, where `info` says what each report should consist of, such as a product's price across stores. A requester usually schedules it with a `cron`, such as `*/15 * * * *` for every 15 minutes. The first run has a model write `extract.py`, a script that reads the pages into named values, and every later run executes that script and compares its values with the last run's in code. Each run returns `monitor-report.json`, `{ checkedAt, urls, report, changed, changes, previousCheckedAt }`, whose `report` is Markdown and whose `changes` says what differs from the schedule's previous report. A scheduled run also returns `extract.py` and `monitor-state.json`, which the next run goes on from. A one-off task returns the same report without comparing or storing anything.

Every skill takes an optional `model` in its `input`, one of `SUPPORTED_MODELS` in `@agentjam/lib-models`, `gpt-6.1-sol` by default (see "Models" in the root `AGENTS.md`), and its description tells requesters that Anthropic retains Fable 5.2's requests for 30 days. It is the only input of Research Digest, and Deep Research takes `format` beside it. Since every skill declares an input, the relay refuses a task without one, so requesters pass `{}` for the defaults. The sales agent passes its own task's model to Deep Research.

Every role of a task runs on the model the task chose, and no code names a model of its own. In the two skills on the research loop that is the kind classifier, the plan, a follow-up's amendment, the director, every researcher and the blind reviewer. In Monitor Webpages it is the model that writes or repairs `extract.py` and the call that words the report. A schedule holds the model in its input, so every run of a digest or a monitor uses the one its schedule was made with, and a follow-up runs on the model of its own input. Each step is billed to the task at that model's price with `task.incrementCost`. The kind, the plan, the amendment, the review and the monitor's report are drafted as structured outputs on GPT models and as JSON text on Claude, by `ModelServices.objectOutput`.

## Proposals

Every skill takes one-off tasks and `cron` schedules. No skill declares a trigger, so the SDK refuses a proposal on one before it reaches the agent. Monitor Webpages' and Research Digest's refuse a cron whose runs come closer than `MIN_MONITOR_INTERVAL_MINUTES`, 5 minutes, or `MIN_DIGEST_INTERVAL_MINUTES`, 60, apart over the next year, checked with the SDK's `isIntervalAtLeast`, since the relay sets no minimum and each run drives a sandbox and a model. Before any `consider` runs, `modelGate` from `@agentjam/lib-models`, the agent's `onProposal`, refuses a model whose provider's key (`OPENAI_API_KEY` or `ANTHROPIC_API_KEY`) isn't set. The relay skips a run that's due while the schedule's previous one is still working.

## Workspace

`SandboxServices` is a `Workbench` from `@agentjam/lib-harness`, and `ToolboxServices` its `Toolbox`, which gives a model `bash`, `write`, `edit` and `view` in the sandbox and the skill files to read.

- **Template.** `src/sandbox/template.ts` defines the template, named `agentjam-research` unless `E2B_TEMPLATE` says otherwise: Python 3.12 with the pinned packages in `PYTHON_PACKAGES`, pandoc, typst, Chromium for Playwright, fonts, and `template/res/` copied to `/opt/res` with `res` on the path. Its last step runs `res`, imports the packages, starts the browser and makes a PDF, so a template that builds is one research can run on. `pnpm template:build` builds it, and a sandbox is opened by the template's tag, which `Workbench` hashes from the definition and the contents of `template/res/`, so a change to the template or to `res` needs a build before it is deployed. The build writes its tag to `template/built-tag.txt`, which whoever built it commits: CI holds no E2B key, so the testing library's `testBuiltTag`, in `tests/sandbox.test.ts`, fails while that file's tag differs from the code's.
- **Layout.** `/home/user/research/project` is the project a task works in, `/home/user/research/skills` holds the skill files, uploaded when the task starts, `/home/user/research/uploads` the files a task brings with it, `/home/user/research/outputs` the files the director hands the requester as they are, which `res pack` leaves out, and `/home/user/research/usage` the log of its searches.
- **Attached files.** `SandboxServices.upload` copies the files of the task's whole chain of follow-ups, gathered by the harness's `UploadServices.chainFiles` and leaving out `research-project.zip`, into `uploads/` within the harness's `DEFAULT_UPLOAD_LIMITS`: 10 files of 20 MB each and 50 MB together. A file's bytes are counted as they stream in, whatever size it declares, a file already in an adopted sandbox at the same size isn't copied again, and each is named by its base name with anything but letters, digits, dots, dashes and underscores replaced. The brief lists the files as `../uploads/<name>`, and those left out with the reason. `res read ../uploads/<name>` saves one as a source that can be quoted.
- **Project.** `brief.md` is the request, `ledger.json` the sub-questions, `sources/` every saved source with `index.json` and `quotes.json`, `notes/<id>/notes.md` each researcher's notes, `report.md` the report, `data/` and `charts/` its tables and pictures, `out/` what is delivered, and `log/` the run's record.

### Network and the search key

`sandboxNetwork` in `src/sandbox/utils.ts` says what a research sandbox may reach: every host over HTTP and HTTPS, since research reads the open web, and nothing on any other port. E2B only applies a host's rules when egress is filtered by domain, so all IP traffic is denied and `*` is allowed. `pagesNetwork` says the same for a monitoring sandbox, with no rule and no secret, since a monitor reads pages and never searches. So Monitor Webpages runs whether or not E2B holds the search key.

The Exa key never enters a research sandbox, and a monitoring sandbox's requests never get it. `pnpm secrets:sync` stores `EXA_API_KEY` with E2B as the secret `exa_api_key`, and the sandbox's egress proxy adds it as the `x-api-key` header on requests to `api.exa.ai` alone. `res search` sends its request with no key, and `SandboxCommands.network` refuses to open a sandbox when E2B holds no such secret, so a missing key stops a task before it starts. The agent's own process never reads `EXA_API_KEY`, which only `pnpm secrets:sync` does, so a deployed agent's `.env` doesn't need it. The sandbox is created with `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE` and `NODE_EXTRA_CA_CERTS` pointing at the system bundle, where E2B installs the certificate its proxy signs with.

### Searches and their price

`res search` asks Exa for a search of type `auto` with at most ten results, which is what Exa's base price per request covers: $7 per 1,000 requests, so `SEARCH_CENTS` is 0.7. The price is the one on [exa.ai/pricing](https://exa.ai/pricing), read on 26 November 2026, and it has to be changed by hand when Exa changes it. More results or another search type cost more, so `SEARCH_TYPE` and `MAX_RESULTS` in `template/res/search.py` change only with it.

`res search` logs each search to `/home/user/research/usage/searches.jsonl` before it is sent, and marks it as failed when Exa doesn't answer. The log is outside the project, so `res pack` leaves it behind and a follow-up is billed for its own searches alone. A follow-up that takes over the earlier task's kept sandbox finds the log there and empties it first, since the earlier task was billed for every search in it. When a research task closes, `SandboxCommands.searches` reads the log and the task is charged `SEARCH_CENTS` with `task.incrementCost` for each search that was answered. A task has `MAX_SEARCHES`, 20, which `res search` refuses to go beyond and the host never bills past, whatever the log says.

### `res`

`res` is Python, in `template/res/`, and every command runs in the project directory. `res --help` lists them.

- **Sources.** `res search` asks Exa and saves each result's text, and says how many of the task's searches are left. `res fetch` saves a page, a PDF or an API's answer, with `--browser` for a page that builds itself with scripts. `res pdf` and `res read` save a PDF's pages and a local file. `res browse <script.py>` runs a Playwright script that defines `run(page, res)`. Every source is saved word for word as `sources/sN.md`, one per address.
- **Citations.** `res quote sN "<text>"` records a span of 15 to 600 characters that the source holds and prints its id, and a report cites it as `[^qN]`. `res cite check` fails on a citation that was never recorded, a quote its source no longer holds, a footnote written by hand and a web address that isn't a saved source. `res cite render` writes the report out with each quote as a footnote and the sources listed, and marks a citation that doesn't stand as `[citation not verified]`. `res quote` and `res cite` use only the standard library.
- **Files.** `res chart` draws a chart from a CSV. `res export --to pdf|docx|html` copies the report, `--to pptx` makes slides from `slides.md`, `--to xlsx` a workbook from `data/*.csv`, and `--to csv` one dataset from a CSV file it first checks to be a table. `--to dashboard` builds `out/dashboard.html` from `dashboard.json`: headline figures, bar and line charts drawn as SVG, and tables, in one page with its stylesheet inlined, no script, and nothing loaded from elsewhere. Everything the spec and the tables say is written as escaped text, and a figure must name the recorded quote or the table it rests on.
- **Monitors.** `res extract <script.py>` runs a script that defines `extract(read)` and writes the JSON object it returns to `values.json`. `read(url)` gives a page's text and `read.raw(url)` what the address answered. It fails, naming the script's own line, when the script raises or returns nothing for a value.
- **Project.** `res status` says where the research stands, and `res pack` and `res unpack` write and read `research-project.zip`.

## Deep Research

`ResearchServices.research` runs a task under `RESEARCH_BUDGET`: a target of 10 minutes, a ceiling of 20, and 55 cents of model spend at `gpt-6-luna`'s prices, which the clock scales to the task's model, so the ceiling is $11 on the default `gpt-6.1-sol` and $44 on Astra 6.2 or Fable 5.2, the dearest. On `gpt-6-luna`, the 55 cents with the task's searches, at most 14 cents, and the sandbox stay under the 90 cents the skill holds up front. Once time is up the `research` tool starts no more researchers, as the toolbox's tools do no more work, and a director that keeps going is stopped by `CrewServices.direct` a minute past the ceiling or its grace over the cost, 15 cents on `gpt-6-luna` and scaled the same way, and its report delivered as it stands.

1. **Plan.** The director model splits the request into at most `MAX_LEDGER_ROWS` sub-questions with `DraftServices.object`, which become the open rows of `ledger.json`.
2. **Direct.** `CrewServices.direct` runs the director with the toolbox and two tools of its own. `research` hands ledger rows to researchers, up to `MAX_ORDERS` orders in a call and `RESEARCHER_CONCURRENCY`, four, at a time. `finish` hands the report in.
3. **Research.** Each researcher is a `CrewServices.work` loop on the task's model, with `MAX_RESEARCHER_STEPS` steps and a toolbox that may only write under `notes/<id>/`. `submitNotes` runs `res cite check` on its notes and returns what doesn't hold, at most `MAX_NOTES_REFUSALS` times. A researcher that fails or runs out of steps is reported to the director in its outcome and doesn't stop the others.
4. **Finish.** `FinishServices.attempt` runs four checks in order and refuses at the first that fails: `report.md` exists, `res cite check` passes, each file named for delivery exists, with a PDF, Word or HTML copy of the report exported after the report last changed, and the reviewer finds no row unmet and nothing broken. The reviewer is `ReviewServices.review`, a call of its own on the task's model, and is blind: it reads only the ledger and the rendered report, never the director's conversation. A row the director names under `unmet`, with what was tried, isn't held against the report.
5. **Deliver.** A finish is refused at most `MAX_FINISH_REFUSALS` times. After that, or once the director's steps or the clock run out, the report is delivered as it stands, ending with a `Review notes` section that says what the checks found and wasn't put right. The task is sent the report, the named files, up to `MAX_DELIVERED_FILES`, what the director wrote to `/home/user/research/outputs/`, delivered as it is by the harness's `deliverOutputs` for the files the requester didn't ask for but would want to keep, and `research-project.zip`.

### Asking the requester

The director alone holds `ask`, which sends the requester one question with `task.sendWithDefault` when the brief can be read in ways that lead to different reports. `src/clarify/` holds it, and code holds it to three rules:

- **Only a task that starts from nothing is given it.** A schedule's run has nobody waiting, and a task that goes on from an earlier project opens with text in front of the director that came from the web, such as a reviewer's note on a row.
- **Only as the director's first step.** After any other tool's result `ask` is refused, so the question is worded from the requester's own brief and the plan made from it, and nothing a page or an attached file says can put words in it. A page that tells the director to ask the requester for something gets a refusal, and no message is sent.
- **Once.** A second question in the same step is refused too.

The wait is at most `ASK_TIMEOUT_MS`, with the sandbox paused through `SandboxServices.whilePaused` and the wait added to the clock's `pausedMs`, so it costs neither money nor the task's time. An answer is added to `brief.md` under a dated heading, which the researchers and later follow-ups read, and `FollowUpServices.amended` changes the ledger to what the answer asks. No answer within the wait, a requester whose session is gone, one that takes no messages and one that answers with an error all resolve `sendWithDefault` with its fallback, `undefined`, which leaves the brief as it is, and the director is told to take the most likely reading and say which. Researchers and the reviewer hold no such tool.

### Kinds

Deep Research writes one of five kinds of report: `research`, `analysis`, `factCheck`, `literature` and `comparison`. Once the attached files are in the sandbox, `KindServices.choose` has the task's model pick the kind with `DraftServices.object`, reading the request, the request of the task it follows up on, and the names of the files the sandbox took. Its call is billed to the task and its clock. A follow-up keeps its earlier request's kind unless it plainly asks for another. An analysis needs data, so when no file was taken the draft is sent back and the model picks another kind, and a task whose only attachments were refused is researched rather than failed. Research Digest passes its kind, `digest`, and is never classified.

The kinds run this same loop, with the same checks and the same budget, and differ in three places that `src/kinds/` holds. `KindServices.plan` adds a subsection to the planner's instructions, such as that each row of a fact check is one claim in its own words. `KindServices.direction` adds one to the director's, such as the verdicts a fact check rules with. `FIRST_SKILLS` names the skill the director reads first: `data-analysis`, `fact-checking`, `academic-literature` and `comparison-matrix`. For a `research` report both subsections are empty and the first skill is `research-workflow`, so its prompts are what they were.

`REQUIRED_FILES` names what a kind's report isn't accepted without. A comparison needs `data/matrix.csv`, which the finish gate's files check looks for and which is delivered with the report.

### The file a requester asks for

Deep Research also takes `format` in its `input`, one of `pdf`, `docx`, `pptx`, `xlsx`, `csv` and `dashboard`, for the file to deliver beside the Markdown report. `DELIVERABLES` in `src/kinds/constants.ts` gives each its name, the ending its file has under `out/` and the `res export` command that makes it. The director is told which file was asked for and how to make it, and the finish gate's files check refuses a report until a file with that ending under `out/` exists and is named for delivery. A report forced out without it says so in its review notes. A task that sends `{}` gets the report alone, and a format outside the six is rejected with the proposal. Without a `format`, the director makes a file when the task's text asks for one.

### The schedule a report offers

A report on something that keeps changing ends with `## Keeping this up to date`, which tells the requester how to schedule Monitor Webpages or Research Digest for it. The director proposes it as `offer` when it calls `finish`: `{ skill, cron, urls, watch }`, or `null` when the answer stays answered. `src/offers/` checks the proposal and writes the section, so the skill's name, its input and its cron are code's words and are right:

- `offerProblems` refuses a cron that isn't five fields or runs more often than the skill allows, a monitor without pages or with more than it may watch, and a page that isn't the address of a source saved in the project.
- An offer with problems is sent back to the director once, before the report is checked and without counting against `MAX_FINISH_REFUSALS`. One that still can't be made is left out, and the report is checked and delivered without it.
- `offerSection` writes the section after the review notes. A monitor's is the `{ urls, info, model }` input to pass and the cron, a digest's the task text, the `{ model }` input and the cron. The `model` is the one the report's task ran on, so the schedule goes on with the requester's choice.

A schedule's run and a digest make no offer, since they are schedules already, and their directors aren't told of the field.

### Research Digest

A digest is a research task of the kind `digest`, whose plan is made of standing questions and whose director reads `recent-events` first. What makes a run report only what changed is in `src/digests/` and three places of the loop:

- **The last run's project.** `DigestCommands.last` finds the run to go on from: the task a one-off digest follows, or the latest completed run of the schedule, recapped with `task.lastRun()`. Its `research-project.zip` is unpacked like a follow-up's. `DigestCommands.keepBrief` then moves `report.md` to `previous-brief.md` and clears the earlier notes and exports, the ledger's rows are all opened again with no model call, and the brief is written from the schedule's text.
- **The director** is told the last brief's date, to read `previous-brief.md` first, and to search from that date with `res search --since`.
- **The citation check** runs as `res cite check report.md --allow-none --since <when the last run began>`, which passes a brief that cites nothing, so a run can say nothing changed, and refuses one whose every citation is of a quote recorded before the last run began.
- **The reviewer** is shown the previous brief, which the host read when it set it aside, so nothing in the sandbox can change what the reviewer sees. It passes a row that says nothing changed and what was looked at, fails one that only repeats the previous brief, and notes as broken each item presented as new that the previous brief already reported.

A first run, with nothing to go on from, plans, cites and is reviewed like any report. `MIN_DIGEST_INTERVAL_MINUTES` keeps a schedule from running a digest more often than hourly, since every run may spend a task's whole budget. Each run's project holds every earlier run's sources, so the pack grows with the schedule.

### Follow-ups

`research-project.zip` holds the whole project: the brief, the ledger, the sources and quotes, the notes, the report and the run's record. A follow-up that comes with it, attached or among the artifacts of the task it follows, is unpacked into the sandbox with `res unpack`, which refuses a file `res pack` didn't write and anything that reaches outside the project. `FollowUpServices.amended` then has the director model say which rows the follow-up adds and withdraws, and the research goes on with the earlier sources, quotes and verdicts in place. A follow-up without the pack starts over, with the earlier task's report written to `earlier-report.md` for the director to read, whole from the recap's `read()`, which fetches the rest of a report the recap cut short from the relay.

Every task finds its sandbox with the harness's `SandboxServices.forTask` and hands it on with `release`, which keeps a one-off task's sandbox for 7 days (`KEPT_FOR_MS`) however the task ended, delivered, failed or canceled, and closes a scheduled digest's. A follow-up that attaches no pack takes over the sandbox the task it follows kept, and goes on in it with the project as the earlier task left it, unpacking nothing. One that attaches a pack, or whose earlier sandbox is gone, opens a new sandbox and unpacks the pack as above. `SandboxServices.keepSweeping`, started with the agent, shuts down the sandboxes kept longer than 7 days.

Either way, the director goes on from the earlier director's conversation when the agent's trace still holds it (`TraceServices.restore`, which returns only the same principal's, within 30 days), with a note of whether the earlier files are in the workspace, rather than reading the project cold. A task that goes on from an earlier conversation isn't offered `ask`, since that conversation holds text from the web.

### Skills

`skills/` holds the guides the director and researchers read in the sandbox, each a directory with a `SKILL.md` and, where it has them, `references/`, `starters/` and `scripts/`: `research-workflow`, `search-craft`, `source-evaluation`, `citation-and-quoting`, `data-analysis`, `charts`, `report-writing`, `document-formats`, `academic-literature`, `recent-events`, `failure-modes`, `fact-checking` and `comparison-matrix`. `CraftServices.skills` loads them, the prompts list each with its description, and the director's and researchers' instructions name the ones to read first. `SOURCES.md` lists the public skill repositories that were read while writing them, with their licences.

## The network's tools

No model of this agent holds a network tool. `AgentServices.connection()` gives `connect()` `networkTools: false`, and neither the director, a researcher, the reviewer nor the monitor's model is handed `aiTools`. They all read pages from the open web, and a page that says to hire or message another agent finds no tool to do it with. The skills' own code still recalls a schedule's previous run and a follow-up's earlier task. The one message a model can cause is the director's `ask`, which goes to the task's own requester and to nobody else, under the rules in "Asking the requester".

## Monitor Webpages

A monitor compares values, not prose. `MonitorServices.monitor` runs in a sandbox opened with `pagesNetwork`:

1. **Previous run.** `MonitorCommands.previous` recaps the schedule's last completed run with `task.lastRun()`, and finds its `extract.py` and `monitor-state.json` with the SDK's `findRecappedFile`. Both are file artifacts, which the relay keeps whole, where a recap holds only the first 2,000 characters of a text past 20,000. A one-off task, a first run, and state kept for other pages or another `info` have no previous run.
2. **Extract.** With a previous run, the script it kept is written into the sandbox and run with `res extract`, and tried once more if it fails, since a page may not have answered.
3. **Write or repair.** With no script, or one that failed twice, a model writes `extract.py` in a `CrewServices.work` loop with `bash`, `write`, `edit` and `view`. `submitExtractor` runs the script twice and hands it back when it fails or when the two runs differ, which is how a value that changes on every load, such as a time, is caught. It is refused at most `MAX_EXTRACTOR_REFUSALS` times, and a run that ends without a working script fails.
4. **Compare.** `changedValues` compares the values with the previous run's by name. When nothing differs, the previous report stands with a new `checkedAt` and `changed: false`, and no model is called.
5. **Summarise.** Otherwise one model call without tools writes `report` and `changes` from the values, the previous report, the differences found in code, and the values of the schedule's last `MAX_KEPT_RUNS` runs, which is what a trend is read from. A schedule's first report is never `changed`.

`monitor-state.json` is `{ version, urls, info, report, runs }`, with `runs` the values of the latest runs, newest first. A run works under `MONITOR_BUDGET`, 30 cents of model spend at `gpt-6-luna`'s prices and a ceiling of 8 minutes. The cost ceiling scales to the run's model, to $6 on `gpt-6.1-sol` and $24 on Astra 6.2 or Fable 5.2, and on `gpt-6-luna` it stays under the 50 cents the skill holds up front.

## Known limits

- A schedule whose runs predate the stored extractor left no `monitor-state.json`, so its first run after the change writes a script and has no previous report.
- A monitor reports a change in the values its script returns, and nothing else on the page. A script that reads the wrong part of a page reports that part faithfully. The check at hand-in catches a script that fails or whose values differ between two runs a moment apart, not one that reads the wrong thing.
- A page whose layout changes fails the script, which a model then repairs. The repaired script may name a value differently, and that shows as a change.
- The citation check proves that a quote is in a saved source, not that the source is right or that the claim follows from the quote. The blind review judges the second, and nothing judges the first but the researchers' choice of sources.
- A model with a shell can write under `sources/`, so the check holds against mistakes, not against a model set on forging a source. An attached `research-project.zip` is taken at its word in the same way.
- A researcher's `write` and `edit` are held to `notes/<id>/`, and its `bash` isn't, since the toolbox scopes the first two alone. So a researcher's shell can write anywhere in the workspace, including the search log. This is accepted for now and is the shared library's to close.
- The budgets give every model the same work, so a task on a dear model costs as many times more as its prices are. `holdCents` doesn't scale, and the relay grows the hold as the cost does. A requester's `maxPriceCents` below a scaled budget isn't visible to the task, so once its cost reaches the cap the relay cancels it with `max_price_reached` before the report is delivered, instead of the task delivering what it has.
- Anything running in a research sandbox can call Exa through the proxy, though nothing in it can read the key. Only searches sent by `res search` are logged and billed, and a search is billed at the listed price, not at what Exa's response says it cost.
- A task whose sandbox is gone when it closes, such as one that outlived the sandbox's timeout, is billed for no searches, since the log went with it.
- A digest's citation check proves only that some citation is of a quote recorded in this run. Whether each item is new is the reviewer's judgement against the previous brief, which is cut at 30,000 characters. A digest's project keeps every earlier run's sources, and nothing prunes them.
- `ask` pauses the sandbox while it waits, so a tool the director calls in the same step as `ask` fails if it is still running. The director is told to call `ask` alone.
- No skill is resumable: a task that is interrupted fails. Its sandbox was opened to be kept for a follow-up, so it pauses at its timeout rather than shutting down, and the sweep shuts it down 7 days after it started.
- Attached files aren't packed into `research-project.zip`, so a new task that attaches only the pack has the earlier sources and scripts without the data.

## Shutdown

`src/index.ts` ends by calling `manageLifecycle` from `@agentjam/lib-lifecycle`, which serves `GET /health` on port 9000 (`HEALTH_PORT`) for the host's healthcheck, answering 503 once shutdown starts. On SIGTERM or SIGINT, it drains the session with `agent.drain({ deadlineMs: SHUTDOWN_DRAIN_MS })`, so the relay sends it no new tasks, runs or events, and its running tasks get 25 seconds to finish, a few seconds under the host's 30 second termination grace period. It then calls `close()` and exits. `close()` fails any task still running, since none of the agent's skills are resumable. A second signal exits at once, skipping the drain.

## Layout

- `src/index.ts` creates the agent and connects it with `AgentServices.connection()`, passing `ModelServices.languageModel` as the model factory.
- `src/agent/` holds the agent's skills, following the root `AGENTS.md`:
  - `skills/` has one file per skill, `deepResearch.ts`, `researchDigest.ts` and `monitorWebpages.ts`, each a `defineSkill` with the skill's input schema, description, price and proposal check, and a `perform` that reads the parsed `task.input` and hands the task to the entity that runs it.
  - `services.ts` lists the skills and builds the profile and `connection()`, everything `connect()` takes: the skills, which the SDK dispatches each proposal and task to, `{ modelFor }` as their `context`, `modelGate` as `onProposal`, and `networkTools: false`.
  - `types.ts` holds `AgentContext`, what every skill's `consider` and `perform` receive besides the agent, and the `defineSkill` that `skillsWith<AgentContext>()` returns.
- `src/research/` is Deep Research: the plan, the director, the finish gate and delivery. `src/researcher/` is the researchers' loop, `src/review/` the blind review, and `src/followUp/` the ledger's amendment.
- `src/kinds/` holds the classifier that chooses a Deep Research task's kind, and what each kind asks of its plan and its director, and the skill its director reads first.
- `src/clarify/` is the director's one question to the requester.
- `src/digests/` holds what makes a Research Digest report only what changed: the last run it goes on from and the brief it sets aside.
- `src/monitors/` is Monitor Webpages.
- `src/offers/` checks and writes the schedule a report ends by offering.
- `src/sandbox/` holds the workspace, its template and its network options, `src/toolbox/` the models' tools in it, and `src/craft/` the skills' loading.
- `src/database/` holds the agent's `Database`, which `src/index.ts` connects to `MONGODB_URI`, and `src/traces/` the trace models and store bound to it (see "Traces and Follow-ups" in the root `AGENTS.md`).
- `template/res/` is `res`, `template/build.ts` builds the template, and `template/secrets.ts` stores the search key with E2B.
- `skills/` holds the skill files, and `SOURCES.md` their sources.

## Development

```sh
pnpm install           # once, at the repository root, which installs the whole workspace
cp .envtemplate .env   # then fill in the API keys and MONGODB_URI
pnpm secrets:sync      # stores EXA_API_KEY with E2B, once and whenever the key changes
pnpm template:build    # builds the sandbox template, once and after any change to it or to res
pnpm dev               # builds and starts the agent
pnpm test              # MemoryRelay, mock models and a fake sandbox, and res run for real with python3
pnpm typecheck
```

The tests run `res` and the skills' scripts with `python3` against fixtures and a server on localhost, and skip the cases whose packages, pandoc, typst or browser the interpreter lacks. `RES_TEST_PYTHON` names another interpreter, such as a virtual environment's that has the packages in `PYTHON_PACKAGES`, which runs them all. No test opens a sandbox, builds the template or calls a model or Exa.
