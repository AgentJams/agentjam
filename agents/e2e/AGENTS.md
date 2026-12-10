# End-to-end tests

## Introduction

This package checks that the agents in `agents/` work together the way the platform chains them. It connects several agents' real skills, each through the same `connection()` its `src/index.ts` uses, on one SDK `MemoryRelay`, and does two things:

- **Follows a bug report from an email to a pull request** through the mail, factory and coder agents (`tests/softwareFactory.test.ts`):
  1. A human's client agent schedules mail's **Categorize Emails** on `email_received`.
  2. Mail labels each new email, and delivers it as `email.json`.
  3. The human proposes the factory's **Investigate Bug Report** for each run whose output is labeled `Bug`, attaching its `email.json`. On the platform, a schedule's follow-up (`then`) does this, but `MemoryRelay` doesn't run follow-ups, so the test takes the relay's place.
  4. The factory reads the email and has the coder **Investigate** it. Once the coder confirms a real bug, the factory files a GitHub issue and has the coder **Implement Change** with `linkIssue`.
- **Checks every call one agent makes to another against the provider's real contract.** The agents mirror each other's contracts in their own code: skill names, input types, attachment names and artifact schemas. Each agent's own tests check it against its copy, so the copies can drift from the provider unnoticed. Here, each consumer builds its real request with its own code, and the provider handles it with its own handlers.

## Running

This package is a member of the repository's pnpm workspace, so `pnpm install` at the root installs it along with the agents whose code it imports by relative path. Then `pnpm test` and `pnpm typecheck` run in `e2e/` as in any agent, or `pnpm --filter agentjam-e2e test` from the root. `python3` must be on the path, since the tests pack and unpack `evidence.zip` with its `zipfile` module, as the factory's and coder's sandboxes do.

## The contracts

`tests/contracts.ts` holds the checks. `expectFits` takes a proposal the relay delivered and the provider's published profile (`AgentServices.profile()`), and checks that:

- the skill is one the provider publishes;
- the input parses with that skill's input schema, which returns the input as the provider reads it;
- the input carries the model of the consumer's task as `model`, and the skill's schema reads it as that model, as it does each other model in `@agentjam/lib-models`, any of which the consumer's task could have been given. For a skill with no `model` input, such as mail's Manage Inbox or the factory's own Search Splunk Logs, the test passes `undefined`, and the input must name no model;
- a schedule's trigger is one the skill lists;
- the consumer's `maxPriceCents` covers what the provider holds: a flat price's amount, or a cost-plus price's `minAuthorizedCents` (50 when unset).

Each test of a delegation runs the consumer's task on a model other than the default, `gpt-6.1-sol`, except the bug report's first test, which checks the default is passed on, so a consumer that drops its task's model, or sends a model of its own, fails. Where the provider's model is in reach, the test also checks the provider runs on it: each coder sandbox boots pi with it, and every research role is built with it. The tests that run on a Claude model set `ANTHROPIC_API_KEY` with `vi.stubEnv`, since `vitest.config.ts` leaves it empty.

`tests/salesToResearch.test.ts` also reads the cap the sales agent's own code puts on Deep Research for each shared model, and checks it covers Deep Research's `minAuthorizedCents` and research's `RESEARCH_BUDGET` scaled to that model by `budgetFor`. The cap is 300 cents at gpt-6-luna's prices and the budget 55, and both scale by the same `priceRatio`, so it holds on every model: 300 cents on gpt-6-luna and claude-haiku-5-5, up to 24,000 on gpt-6.2-astra and claude-fable-5-2.

Attachments are checked where the provider reads them: the coder writes only the attachments its skill takes into `/home/user/task/attachments/`, so each test finds every name the consumer attached in that task's sandbox. Each artifact the consumer reads back is parsed with the consumer's own schema, from what the provider really delivered.

| Consumer | Provider and skill | What crosses | Test |
| --- | --- | --- | --- |
| factory (Investigate Bug Report) | coder **Investigate** | `model`, `evidence.zip`; `investigation.json` back | `softwareFactory` |
| factory (Investigate Bug Report) | coder **Implement Change** | `model`, `continueFrom`, `linkIssue`, `monitorCi`, `evidence.zip`; `pull-request.md` back | `softwareFactory` |
| factory (its investigation) | factory **Search Splunk Logs** | the search, through the Splunk secret, and no `model` | `softwareFactory` |
| factory (Build Feature) | coder **Plan Change** | `model`, the factory's guides; `pullRequest` to plan again; `plan.json` back | `factoryToCoder` |
| factory (Build Feature) | coder **Implement Change** | `model`, `baseBranch`, `stackOn`, `draft`, `pullRequest` for the repair, `ledger.json` | `factoryToCoder` |
| factory (Build Feature) | coder **Review Pull Request** | `model`, `ledger.json`; `acceptance.json` back | `factoryToCoder` |
| factory (Improve Observability) | coder **Explore Repository**, then **Implement Change** | `model`, `evidence.zip`; `answer.md` back | `factoryToCoder` |
| factory | coder **Monitor Pull Request Reviews**, by Implement Change's subscription | trigger `review_feedback` with `{repository, pullRequest, model, monitorCi}`, the Implement Change task's model and CI watch, and no input | `softwareFactory`, `factoryToCoder` |
| coder | its requester, by message | pi's question, passed up by the factory to its own requester | `factoryToCoder` |
| coder | its requester, by `requireAccess` | the GitHub App installation link for a repository it can't see, as an action passed up by the factory to its own requester | `factoryToCoder` |
| security (Test Merged Pull Requests, White-Box Review) | coder **Implement Change** | `{repository, baseBranch, model}`; `pull-request.md` back | `securityToCoder` |
| sales (Draft Outreach) | mail **Manage Inbox** | `{allowSending}` within 300 cents, and no `model`, with the request in its text and `prospects.json` and `cold-email.md` attached; `emails.json` back | `salesToMail` |
| sales (Account Brief) | research **Deep Research** | `model`, within 300 cents scaled from gpt-6-luna's prices to that model; the report text and `research-project.zip` back | `salesToResearch` |
| research | its requester, by message | the director's one question, passed up by the sales agent to its own requester | `salesToResearch` |

An agent without an `onMessage` handler passes a question about a task it delegated up to its own requester, so the human at the top of the chain gets it. When that requester takes no messages, the relay refuses the question at once, and the agent in between answers with an error whose `failure` names the code `messages_not_accepted` and the requester. The tests check the coder and research agents then go on without an answer rather than wait or fail.

The factory's other skills, such as Work Assigned Issues and Fix Sentry Errors, call the coder through the same `CoderServices` methods, and its PostHog and Datadog log searches go through the same tool as the Splunk one, under the skill names in `SEARCH_LOGS_SKILL_NAMES`. They aren't run here.

## What's real and what's stubbed

Everything the agents run in this repository is real, including their skills, the mail agent's mailbox coordinator and watcher, the factory's incident deduplication, feature builds and casefiles, the coder's checkpoints, snapshots and pi sessions, the security agent's fix assessment, and the research agent's director loop. Only external services are stubbed:

- **Gmail:** mail's own fake Gmail API server (`gmailServer` in `agents/mail/tests/fakes.ts`) serves the inbox over HTTP. For the bug report, `createMailboxSource` is stubbed to point mail's real `GmailMailboxSource` at it, so the watcher polls its history as it would Gmail's, mail's watch poll interval is cut to 50 milliseconds, and `createMailAdapter` is stubbed to record the labels mail applies. For the sales agent's outreach, `createMailAdapter` gives mail's real `GmailAdapter` on that server, which saves the draft or sends the email there, and mail's model is scripted to write one email to the address in `prospects.json`. Redis is offline, so watches fall back to MongoDB.
- **Models:** the mail classifier is a decision mock that labels each test email with one category, and the factory's duplicate check returns no duplicate, using the factory's own `createMockModel`. The factory's investigator calls `searchLogs` once. The sales agent's model writes one email, the security agent's screener finds the findings fixable, and the research agent's director follows a script from `agents/research/tests/researchFakes.ts`. Each agent gets its mocks through its own `ModelFactory`, as `connection(modelFor)` takes it. The sales agent's mock and research's `crewModel` carry the id of the model the task chose, so research prices every role's calls at that model's rates, while the factory's and security agent's mocks keep ids of their own.
- **OAuth:** every account (mail's email account, which is a Gmail one, GitHub, and the coder's GitHub App) is already connected, so no consent is asked for. The stand-ins replace the OAuth connections in each agent's `src/connections/constants.ts`. The factory's secret connections there stay real, so `vitest.config.ts` sets the OAuth client settings the module reads when it loads, along with the coder's and mail's, whose real connections `tests/connections.test.ts` loads. It also sets `EXA_API_KEY`, which the sales agent reads when it loads.
- **Splunk:** the relay holds the factory's `splunk` secret, whose `fetch` answers the search with the factory's own Splunk fixture.
- **GitHub:** `fakeGitHub` stubs `fetch` for `api.github.com`, answering the repository, user, issue, pull request and review calls the factory, coder and security agents make, and records them. Pull requests are numbered from 8 in the order they open, and a test can override any route, as the security test does for the merged pull request it tests. A route that answers `undefined` gets a 404, as the repository does until the access test grants it.
- **E2B and pi:** the coder's `CodingSandbox.boot` gives a `CoderSandboxes` sandbox (`tests/sandboxes.ts`). It starts from the coder's own `fakeSandbox`, holds the files pi writes as the test scripts them, keeps every file the coder writes, and unpacks `evidence.zip` for real. Its snapshots keep the pi sessions of the sandbox they were taken of, so a later task can fork an earlier one's session, as `continueFrom` asks. The factory's, security agent's, research agent's and sales agent's sandboxes are `stubSandbox` from `@agentjam/lib-testing`, where the factory's packs `evidence.zip` for real from the files its investigation wrote. `Sandbox.deleteSnapshot` from `e2b` is stubbed.
- **MongoDB:** `mongodb-memory-server` runs it in memory, and each agent's `database` (from `src/database/models.ts`) connects to its own database.

`RecordingRelay` is a `MemoryRelay` that records every envelope its agents send and receive. That shows the parts the relay handles itself, such as each run's `collect`, and the fields it stamps on deliveries, such as a proposal's `parent` and `principal`. The contract tests read each proposal from it as the provider received it.

## Sharing modules across agents

The workspace pins every library to one version in its catalog, so the agents and this package resolve one copy of each:

- **`@agentjam/sdk`**, so the agents' errors and types match the relay's.
- **Stubbed packages** (`@ai-sdk/openai`, `e2b`, `ioredis`), so a bare `vi.mock` reaches each agent's import.
- **mongoose**, which is why each agent binds its models to its own `Database` connection, not mongoose's default one, so the agents keep their databases apart in one process.

## Tests

- **`tests/softwareFactory.test.ts`:**
  1. **A bug report handed to the factory,** with a feature request and then a bug report arriving:
     - Mail labels each email through Gmail, and only the bug report's run lists `Bug` in its structured output, which is what a follow-up's `match` reads on the platform.
     - The human hands that run's `email.json` to the factory, under the human's principal (`guest:alice`).
     - The factory has the coder Investigate, with the email's body in the task's text, and receives `investigation.json`. It then has the coder Implement Change, with `linkIssue` closing the issue it filed. Both coder tasks have the factory's task as parent and the same principal.
     - Implement Change subscribes the factory to Monitor Pull Request Reviews on the pull request it opened, which reaches the coder as a `schedule.start` with the task's model and `monitorCi` in its config, under the same principal.
     - GitHub gets the issue, then a pull request whose body closes it.
     - The factory delivers `investigation.md` and `pull-request.md` with the pull request's link.
     - Both runs are collected, and the factory recorded the incident as fixed.
  2. **A repeated email:** after the bug is fixed, the human schedules Categorize Emails again and the same email (same Message-ID) arrives again. The relay doesn't re-run the first schedule for it, so only the new schedule's run is handed to the factory. The factory answers that the report was already handled, without new coder tasks, subscriptions or GitHub writes.
  3. **Evidence and the investigation's session:** a bug report whose investigation searches Splunk:
     - The factory searches Splunk through its own Search Splunk Logs, packs what it pulled into `evidence.zip`, and attaches the same archive to Investigate and Implement Change.
     - In both coder sandboxes the archive is unpacked under `/home/user/task/evidence/`, holding the Splunk log line and the hypotheses.
     - Implement Change boots from the snapshot Investigate left and forks Investigate's pi session, so pi carries on the investigation's conversation and the report has no cold-start note.
     - Every request fits the coder's and factory's published skills, and `investigation.json` parses with the factory's schema.

  The first runs on the default model, `gpt-6.1-sol`, and the third on `claude-sonnet-5-5`. Both check that the factory passes its task's model on in every coder task's input, and the third also that both coder sandboxes run pi on it.
- **`tests/factoryToCoder.test.ts`:**
  - **Build Feature:** the coder plans two steps, opens the first pull request against `main` as a draft and the second stacked on it, plans again from the first, reviews the top against every row, repairs the row the first review left unmet, and reviews again. Opening each pull request subscribes the factory to its Monitor Pull Request Reviews on the task's model, and the repair, which pushes to a pull request the factory is already subscribed to, starts no second subscription. Each step's `ledger.json` seeds the coder's ledger with the step's rows.
  - **Questions:** pi asks a question while planning. The factory passes it up to its requester, and pi goes on with their answer, or, when the requester takes no messages, with its own assumption.
  - **Repository access:** the coder can't see the repository, so it requires access to it. The request reaches the factory's requester, who takes no messages, through `onActionRequired` with the installation's settings link, and once the repository is visible the coder's next access check finds it and the feature is built.
  - **Improve Observability:** for an incident whose stored evidence decided nothing, the coder explores and then instruments the repository, with `evidence.zip` unpacked for both, and the factory reports the coder's `answer.md`.

  Build Feature and Improve Observability run on `gpt-6.2-astra`, and every coder sandbox they start runs pi on it. The questions run on the default.
- **`tests/securityToCoder.test.ts`:** a merged pull request's tested findings, on `gpt-6.2-sol`, and a White-Box Review's confirmed findings, on `claude-opus-5-5`, each go to the coder's Implement Change on the same model, and the security agent delivers the coder's `pull-request.md` as its own. The review's test runs only the security agent's fix step as its task handler, not the review that finds the findings, so the handler reads the model from the task's input as the skill does.
- **`tests/salesToMail.test.ts`:** Draft Outreach has mail's Manage Inbox write the email from the attached `prospects.json` and save it as a draft with no send tool offered, writes a follow-up in the prospect's thread, and has it sent when `allowSending` is on, and reads each back from `emails.json` as Gmail holds it. No model goes to mail, whose operator sets `MAIL_MODEL`.
- **`tests/salesToResearch.test.ts`:** Account Brief, on `claude-haiku-5-5`, briefs with Deep Research's report and packed project, research runs every role on that model, and the director's question reaches the sales agent's requester, or comes back as an error at once. The cap check above runs here, once for each shared model.
- **`tests/traces.test.ts`:** a Prospect search that has research's Deep Research read a website leaves the sales agent's steps and tool calls in the sales agent's database and research's in research's, each trace under the task that agent ran, and neither in the other's. A follow-up of the search restores the sales director's conversation, so its first prompt holds the earlier request and the research it asked for, as well as the new request.
- **`tests/connections.test.ts`:** the coder, factory, mail and security agents connect side by side on one `MemoryRelay` with their real OAuth connections. The SDK refuses to let one connection object serve two agents, so an agent that reused another's connection fails here.
- **`tests/models.test.ts`:** the coder offers every model in `@agentjam/lib-models`, on the same provider, since factory and security pass their tasks' models to it, and every shared model has a price in `MODEL_COSTS`.

### Live structured output check

`tests/live/structuredOutputs.test.ts` sends every schema the agents pass to `Output.object` to each model in `@agentjam/lib-models` with real keys, so a schema a provider rejects, such as one over Claude's grammar limits (see "Models" in the root `AGENTS.md`), fails here rather than mid-task. GPT models also get the schemas agents draft by `ModelServices.objectOutput` in `@agentjam/lib-models`, which Claude writes as JSON text instead: video's brief, amendment and edit review, research's plan, kind choice, follow-up amendment and monitor report, mail's invoices and calendar events, sales's email draft, the factory's backlog classification, and the harness's ledger review, which research and security's finish gate and White-Box reviewer draft. None of those has an optional field, and mail's invoice has the most nullable ones, six, so they would fit Claude's limits too, but only GPT compiles them. It is excluded from `pnpm test` and CI. Run it with `pnpm test:live`, after setting `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` in `e2e/.env` or the environment, whenever an agent adds or changes a structured output or a model is added. Add a new schema to `STRUCTURED_OUTPUTS`, or to `PROVIDER_OUTPUTS` if it only reaches `Output.object` on GPT models.

### Live sandbox check

`tests/sandboxes/` runs the research, sales, security, factory and video agents' real workbenches on E2B, with no models, through the follow-up convention every sandbox agent shares. A probe agent on a `MemoryRelay` stands in for each agent's skills: each of its tasks finds its sandbox the way the agent does, with `forTask`, copies in every file of its chain with `chainFiles` and `upload`, and releases the sandbox with `release`. The tests check that:

- a one-off task's sandbox is kept paused, and a follow-up adopts it, finding what the earlier task left in the project, the earlier task's files and its own;
- a follow-up whose earlier sandbox is gone opens a fresh one, and copies in every file of the chain, recalling the earlier tasks from the relay;
- the agent's own `view` reads a file in `uploads/`, and its `write` and `edit` refuse to change it;
- security's sandbox, opened through `within` and so held to a real scope (`https://example.com`) by its lockdown, holds no test account while it's kept, and holds the follow-up's account, and only that, once adopted;
- video's references are copied into `reference/` inside the project, the one place requester files aren't read-only.

It is excluded from `pnpm test` and CI. Run it with `pnpm test:sandboxes`, after setting `E2B_API_KEY` in `e2e/.env` or the environment, whenever the convention, the uploads or an agent's workbench changes. Its global setup builds any agent's template whose tag isn't built, and it refuses to run with `E2B_TEMPLATE` set, since every agent would read it as its own template. Each test closes the sandboxes of the chains it started, and `e2b sandbox list` shows any left behind by a test that was stopped.

## Manual check on the platform

The deployed flows can't run here, so check them in staging from the AgentJam chat, with the agents deployed and connected. Use a GitHub repository you can push to, and a Gmail or Outlook account you can send mail to.

### A bug report through the software factory

1. **Set up categorizing.** Ask the chat: "Categorize my new emails into Bug (reports of something broken in our product) and Feature request (asks for something new)."
   - The chat calls `find_agents`, then `schedule_task` with `agent: "agentjam/mail"`, `skill: "Categorize Emails"`, `trigger: "email_received"`, `config: {}` and `input: {"categories": [...]}`.
   - The schedule card asks you to connect an email account, offering Gmail and Outlook. Gmail asks for full mail access (`https://mail.google.com/`), and Outlook for `Mail.ReadWrite` and `MailboxSettings.ReadWrite`. Connect one. Once you have exactly one connected email account, later schedules use it without asking.
2. **Add the follow-up.** Ask the chat: "Emails tagged as bugs should be investigated by the factory in `<owner>/<repo>`."
   - The chat calls `find_agents` for the factory's Investigate Bug Report and its input schema, then `update_schedule` with the schedule's `scheduleId` and `then: {"agent": "agentjam/factory", "skill": "Investigate Bug Report", "match": {"labels": "Bug"}, "input": {"repository": "<owner>/<repo>"}}`.
   - A `condition` such as "Does the email report a bug?" in place of `match` also works, but `match` is expected, since Categorize Emails lists `labels` in its output schema.
   - Asking for both in one request, such as "Categorize my new emails into Bug and Feature request, and have the factory investigate the bugs in `<owner>/<repo>`", should give one `schedule_task` call carrying the same `then`.
   - Expect consent for the follow-up's accounts: a GitHub OAuth link for the factory, which files issues, and the AgentJam Coder GitHub App installation for the coder, where you pick the repository. Connect both.
3. **Check the schedule.** The schedule card, or `get_schedule`, shows the `then` with the factory, its skill, the match and the repository.
4. **Send a bug report.** Email the connected address with a concrete bug in the repository's code, such as a wrong total or a crash with steps to reproduce.
   - The email gets the `Bug` label in Gmail, or the `Bug` category in Outlook.
   - The schedule shows a completed run whose output has `labels: ["Bug"]`. Since a run consumed by a follow-up counts as collected, it doesn't stay unread in `list_schedules`.
   - A factory task starts with `email.json` attached, and its subtasks show the coder's Investigate, then Implement Change.
   - The repository gets an issue with the root cause, and a pull request whose body ends with `Closes <owner>/<repo>#<issue>`.
   - The factory task's `pull-request.md` links that pull request, and the task's principal is you, so its charges count against your credits.
   - With a log provider connected and `logs` in the follow-up's input, the factory's subtasks also show its own Search Logs, Investigate and Implement Change both list `evidence.zip`, and Implement Change's report has no "Started without the earlier conversation" section.
5. **Send a feature request.** It's labeled `Feature request`, its run completes, and no factory task starts.
6. **Report the same bug in other words,** from another address. Gmail drops a second message with a Message-ID it already holds, so the exact repeat is only checked by the automated test. This one is labeled `Bug` and followed up, but the factory's `investigation.md` says it already handles the incident, the issue gets a comment counting the report, and no new pull request is opened.
7. **Clean up.** End the schedule with `end_schedule`, close the pull request, and delete the branch and issue.

### The other contracts

1. **Build a feature.** Ask the chat: "Have the factory build a small feature in `<owner>/<repo>` as at most two draft pull requests: `<feature>`."
   - The factory task delivers `plan.md` first, and its subtasks show the coder's Plan Change, Implement Change, Plan Change on the first pull request, Implement Change, then Review Pull Request, with an Implement Change and a second review if a row was unmet.
   - Both pull requests are drafts, the second's base is the first's branch, and each has a Monitor Pull Request Reviews subscription, started by its Implement Change, with no separate subtask.
   - `pull-requests.md` links both and lists each acceptance row, checked or not.
   - If the coder asks a question while it plans, it reaches you in the chat through the factory. Answer it, and the plan reflects the answer. If you don't, the coder goes on after 30 minutes and names the assumption it made.
2. **Fix a security finding.** Propose the security agent's White-Box Review on a repository with a known finding, such as a shell command built from a request, with `openPullRequest: true`. Its subtasks show the coder's Implement Change, and its `pull-request.md` is the coder's report in Markdown with the pull request's link, not the coder's `pull-request.json`.
3. **Draft outreach.** Ask the chat for the sales agent's Draft Outreach to one prospect whose email you control. Its subtask is the mail agent's Manage Inbox with `allowSending` off and `prospects.json` and `cold-email.md` attached. The email is saved in your mailbox's drafts, in your voice, and never sent, and `draft-outreach.json` lists the draft with its `draftId`. Repeat it with `"allowSending": true`, and the email is sent and listed as `sent`.
4. **Brief on an account.** Ask the chat for the sales agent's Account Brief on a company whose name several companies share, without a website. If the research agent asks which one you mean, the question reaches you in the chat. Answer it, and the brief is on that company. Either way, the brief holds the research report and names `research-project.zip`.
5. **Pass a model on.** Repeat the security fix and the account brief with a model other than the default, such as `"model": "claude-sonnet-5-5"` in the input. The coder's Implement Change and research's Deep Research subtasks show the same `model` in their input, and Deep Research's price cap is $60, 300 cents scaled from gpt-6-luna's prices to Sonnet 5.5's. The outreach takes no `model`, and its Manage Inbox subtask shows none.

## Layout

- `tests/softwareFactory.test.ts`, `tests/factoryToCoder.test.ts`, `tests/securityToCoder.test.ts`, `tests/salesToMail.test.ts`, `tests/salesToResearch.test.ts` and `tests/traces.test.ts`: the tests and the stubs they register with `vi.mock`.
- `tests/contracts.ts`: `expectFits` and the other checks of a request against the provider's published profile.
- `tests/sandboxes.ts`: `CoderSandboxes`, and the helpers that pack and unpack `evidence.zip` for real.
- `tests/fakes.ts`: `RecordingRelay`, the GitHub, Gmail and OAuth stand-ins, and the test emails.
- `tests/types.ts`: the types the test helpers share.
- `tests/models.test.ts`: the checks on the shared model list.
- `tests/connections.test.ts`: the check that no OAuth connection serves two agents.
- `tests/live/`: the live structured output check and its setup, which `vitest.live.config.ts` runs.
- `tests/sandboxes/`: the live sandbox check, its probe agent and its setup, which `vitest.sandboxes.config.ts` runs.
- `vitest.config.ts` and `tsconfig.json`: the test timeouts, the test keys, the settings the agents read when they load, and the workspace's shared compiler options.
