# Security

## Introduction

The security agent black-box tests websites on the AgentJam network. It tests a website the requester is authorized to test, the way its users and attackers would, from an E2B sandbox that reaches nothing but that website, and delivers `security-report.md` with each finding's severity, steps to reproduce, evidence and suggested fix, and what was and wasn't covered. Around that test, it retests a finished test's findings, watches a website's attack surface for changes, and reviews the code of a repository its requester owns, in a sandbox with no network. Every skill is priced `metered` at raw cost with no markup, billing each task for its model tokens and its sandbox's time, with a rate card, a typical range and a note from `src/agent/constants.ts`.

The agent runs on `@agentjam/lib-harness`: a director model works in the sandbox with the library's `Toolbox` (`bash`, `write`, `edit`, `view`, `readSkill`) and the `sec` CLI, a `Clock` budgets it, and `FinishServices` and `ReviewServices` decide what is delivered.

## Skills

1. **Black Box Test** takes `{ url, instructions?, login?, secondLogin?, model? }` as structured `input`, and optionally an attached API schema, and runs once per task. `instructions` say what to test, and `login` is a test account `{ username, password, loginUrl?, notes? }`. `secondLogin` is a second one that shouldn't see the first's data, so the test can compare what the two are shown. The schema is an OpenAPI 3 or Swagger 2 document as JSON or YAML, or a GraphQL schema as its schema language or an introspection result, whose endpoints are added to the test's map (see API schemas). `instructions` may be left out only when a schema is attached.
2. **Test Merged Pull Requests** takes `{ url, instructions?, login?, secondLogin?, openPullRequest?, model? }` and only runs as a schedule on the `pull_request_merged` trigger. Its config is `{ repository: "owner/name", branch?, deploymentEnvironment?, pollIntervalMinutes? }`, where `branch` defaults to the repository's default branch. Each run tests the website with the merged pull request's title, description and changed files in the prompt, so the model focuses on what changed. With `openPullRequest: true`, each run also has the coder agent open a pull request fixing its findings.
3. **Retest** takes `{ login?, secondLogin? }` and runs once per task, as a follow-up of a finished test or with that test's `retest-bundle.json` attached. It runs the script of each of the test's findings again, unchanged, and reports which still reproduce. No model takes part in it.
4. **White-Box Review** takes `{ repository, branch?, instructions?, openPullRequest?, model? }` and runs once per task. It reviews the code of a GitHub repository the requester's GitHub account owns or administers, by reading it in a sandbox with no network. A reviewer shown only each finding and the code it cites confirms it or not, and with `openPullRequest: true`, the coder agent opens a pull request fixing the confirmed findings.
5. **Attack Surface Monitor** takes `{ url }` and only runs as a cron schedule. Each run maps the website and checks its headers, TLS configuration and cookies, with reads alone and no model, and reports only what changed since the schedule's previous run.

`model`, which every skill that calls a model takes (Black Box Test, Test Merged Pull Requests and White-Box Review), is one of `SUPPORTED_MODELS` in `@agentjam/lib-models`, `gpt-6.1-sol` by default (see "Models" in the root `AGENTS.md`). The whole task runs on it: it directs the test, reviews each finding blind in a conversation of its own, and checks the report's fixability, or reads the code in a White-Box Review and then judges each finding blind, and it is passed in the coder task's input, so the fix runs on it too. Its description tells requesters that Anthropic retains Fable 5.2's requests for 30 days, which matters here because a test account's username reaches the model in the prompt, as does whatever the redaction step can't take out of a tool result, such as a session cookie (see "Credentials"). Retest and Attack Surface Monitor run scripts alone: they take no `model`, call none, and are taken whether or not a provider's key is set.

## Flow

1. The SDK refuses, before the agent sees it, a proposal its skill's `runsAs` doesn't allow (Black Box Test, Retest and White-Box Review run only once, Test Merged Pull Requests only on its trigger, and Attack Surface Monitor only on a cron), one on a trigger its skill doesn't declare, input its skill's schema rejects, and a Retest without the file its `attachments.mustInclude` requires (see Retest). Black Box Test's `consider` rejects a proposal with neither `instructions` nor an attached API schema before anything else. `onProposal` then rejects, for the skills that take a model, a model whose provider's key (`OPENAI_API_KEY` or `ANTHROPIC_API_KEY`) isn't set, with `modelGate` from `@agentjam/lib-models`.
2. When the input has no `login`, `assessLoginRequirement` asks `LOGIN_CHECK_MODEL`, `gpt-6-luna` whatever the task's model, since nothing is billed before acceptance, whether the requested test can only be carried out while signed in. If it can, the proposal is rejected with a reason asking the requester to propose again with `input.login`. The relay only supports OAuth actions before acceptance, so a rejection is how the agent asks for credentials.
3. For Test Merged Pull Requests, the SDK then sends the requester's human a link to connect their GitHub account, plus the coder agent's when `openPullRequest` is set, and activates the trigger once they have.
4. Before the login is considered, `considerTest` in `src/agent/utils.ts`, which the `consider` of every skill that takes a `url` calls, refuses a website a sandbox couldn't be held to (`readTestScope`): one that isn't `http` or `https`, isn't on the public internet, has a hostname on another port than its scheme's default, or whose `login.loginUrl` is on another origin.
5. `runBlackBoxTest` opens a sandbox held to the website's origin (see Scope enforcement), and the director works in it until it calls `finish`, which the finish gate decides. It then delivers `security-report.md` first, then `security-report.sarif`, `findings.json`, `coverage-ledger.json`, `retest-bundle.json`, the text files the director wrote to `/home/user/assessment/outputs/` (see Credentials) and `traffic.jsonl`. The sandbox is released and the cost reported however the test ends (see Follow-ups), and `traffic.jsonl` is delivered even when the test fails.

## Models

- A task builds its model once, with `modelFor(input.model)`, and every role of the task runs on it: the director of a test or of a review, the blind reviewer of a test's or a review's findings, and the fixability check. No skill names a model of its own. The one exception is the login check, which asks `LOGIN_CHECK_MODEL` (`gpt-6-luna`) while a test is proposed, since nothing is billed before acceptance.
- Both coder tasks, a tested merge's fix and a review's fix, are proposed by `FixServices.delegateFix`, which puts the task's `model` in the coder task's input.
- A model fills three objects through `Output.object`: `loginRequirementSchema`, `fixAssessmentSchema` and the harness's `reviewSchema`, which the finish gate and the White-Box review ask `ReviewServices` for as a structured output on GPT models, and as JSON text on Claude, by `ModelServices.objectOutput`. Each is a few required fields with none optional or nullable, well inside Claude's limits (see "Claude's schema limits" in the root `AGENTS.md`), and `tests/models.test.ts` counts them. What `sec` prints, such as the gate's reading with its nullable fields, is parsed by the host and never compiled by a provider.
- No tool is `strict`, no request forces a tool call, and none sets a temperature, which the same test checks. `finish` is the harness's closing tool, so a model that stops without calling it is nudged, and its work is then delivered as it stands.
- The director's and the reviewer's calls are billed a step at a time, by the harness's `spend`, to the task with `task.incrementCost` and to its clock, and the sandbox's time is billed to the task when `workbench.release(workspace, task)` keeps or closes it. The fixability check is one step, billed to the task from that step's usage, and the login check isn't billed.

## Scope enforcement

A test is held to the one origin its requester authorized by three layers, each beneath the last, so the model is the least trusted of them.

1. **The sandbox's network.** `ScopeServices.pin` resolves the website's host once, on the agent's machine, as the test starts, and refuses the test when any address it resolves to isn't public. `sandboxNetwork(scope)` in `src/scope/utils.ts` then builds the E2B network options `Workbench.open(taskId, network)` is given: `allowOut` holds that one address, never the name, and `denyOut` all traffic. E2B applies it outside the sandbox, so nothing in the sandbox can widen it. A subdomain, the parent domain, a host a redirect points to, and wherever the website's name points later are all unreachable.
2. **The sandbox's proxy.** `template/bin/lockdown.py` runs as root before the model's first step. It takes `sudo` from the model's user, makes the proxy's code and policy root's alone, starts mitmproxy as its own user with `template/sec/proxy.py`, trusts its certificate authority, and loads nftables rules that let only root send anything off the machine freely, and the proxy's user only to the pinned address on the scope's port. Everything else reaches loopback alone, so every request passes through the proxy, which decides it with `template/sec/policy.py`:
   - a request to any origin but the scope's is refused, and every connection is made to the pinned address, which the proxy never resolves again
   - only the methods of the task's policy are forwarded: GET, HEAD, OPTIONS and POST, and PUT and PATCH as well when a test account was given. DELETE never is
   - requests are held to 300 a minute, and state-changing ones to 20
   - one line for each request, forwarded or refused, is written to `traffic.jsonl`, which the model's user can't write, and which the requester receives as the test's audit trail
3. **The rules of engagement.** The prompt's rules are all still there, and the `rules-of-engagement` skill restates them. They are the only layer that covers what a permitted request does once it arrives.

`template/bin/preflight.py` then runs as the model's user and tries each way out: `sudo`, `su`, a direct connection, a DNS lookup, writing the policy. `SandboxServices.within` uses the sandbox only when every step of the lockdown and every check of the preflight reported that it held, and otherwise fails the task with nothing tested.

## Sandbox

- `src/sandbox/services.ts` holds the agent's one `Workbench`. Its template (`src/sandbox/template.ts`, built from `template/`) is Ubuntu 24.04 with mitmproxy 12.3.1 in an environment of its own, Python with `requests`, BeautifulSoup, PyYAML and Playwright with Chromium for the model's scripts, Bandit 1.9.4 and detect-secrets 1.5.0 for a code review, OWASP ZAP 2.17.0 for its passive scanner, and `curl`, `jq` and `openssl`. Each version is pinned, and ZAP's download is checked against its SHA-256.
- `pnpm template:build` builds the template with the `E2B_API_KEY` in `.env`. The template's tag, which `Workbench` computes, hashes its definition and the contents of the files it copies from `template/sec` and `template/bin`, so a change to the CLI, the proxy or the lockdown asks for a new build. The build writes its tag to `template/built-tag.txt`, which whoever built it commits: CI holds no E2B key, so the testing library's `testBuiltTag`, in `tests/sandbox.test.ts`, fails while that file's tag differs from the code's.
- The project directory is `/home/user/assessment/project`, the skills are uploaded beside it, and the test accounts are written to `/home/user/assessment/account.json`, outside the project.
- The requester's other files, from the task and every earlier task it follows up on, are copied read-only into `/home/user/assessment/uploads/` with `workbench.upload` (`DEFAULT_UPLOAD_LIMITS`), and the director's prompt lists them under "Attached Files". A Black Box Test's API schema stays out of them, and its prompt warns that a HAR capture or an API collection can hold live credentials, which the redaction step doesn't know of. `assess.account()` reads the first from it, and `assess.account("second")` the second.

## The `sec` CLI

`template/sec/sec.py` is baked into the template as `sec`, and runs each repeatable step as one command, so the model doesn't improvise it:

- `sec scope` prints the origin, the methods and the rates the proxy holds the test to.
- `sec map` reads the website with GET requests and writes `map.json`: its pages, forms, endpoints and the links to other origins it noted and didn't follow. It skips links whose names say following them would change something. When the task has an API schema, the endpoints it describes are added without being requested.
- `sec schema` lists the endpoints the task's API schema describes, and sends nothing.
- `sec check [headers cookies cors tls content scan]` runs read-only checks and writes what they observed to `checks.json`. `tls` is a handshake the proxy makes itself, since everything else in the sandbox sees the proxy's certificate, and `scan` runs ZAP's passive rules over the mapped pages with a plan that can hold no active job.
- `sec finding add` records a finding with a script that demonstrates it, and refuses it unless the script exits 0. `sec repro` runs the scripts again, and `sec finding drop` rejects a false positive with a reason.
- `sec replay --as second --url ADDRESS --marker TEXT --signin FILE` compares one address across the two test accounts. It requests it with GET as the account that owns what the address holds, as the other account and signed out, and looks in each answer for the marker, a piece of text only the owner's content holds. When the other account is shown it and a signed-out visitor isn't, it records a finding whose script repeats the comparison. It prints each status and whether the marker was there, and nothing else of any response.
- `sec coverage set` states one category of the OWASP Web Security Testing Guide as `covered`, `partial`, `not-covered` or `not-applicable`, with a note.
- `sec report` renders `security-report.md` and `security-report.sarif` from `findings.json`, `coverage.json` and `summary.md`, scoring severity from each finding's CVSS 3.1 vector. `--force` renders what stands and says what is missing.
- `sec gate` is the host's: it runs every script again and writes the evidence the reviewer is shown.
- `sec traffic` shows the proxy's record of the requests made.
- `sec monitor [--previous FILE]` is the host's too: it builds the map, runs the header, TLS and cookie checks, and writes the surface it found and how it differs from a previous run's.
- `sec code unpack`, `scan`, `add`, `list`, `drop`, `review` and `report` are a code review's steps, described under White-Box Review. They read no policy and send nothing.
- `sec bundle` and `sec retest` are the host's as well: the first gathers a finished test's findings and scripts, and the second runs a bundle's scripts again in a later sandbox.

A script imports `assess`, whose `fetch` refuses a URL outside the scope before sending it and marks an answer the proxy made itself, so a refusal is never read as the website's.

## Finish gate and coverage ledger

`GateServices.attempt` in `src/gate/` decides whether a test its director calls finished is delivered, through the library's `FinishServices`:

1. `sec gate` runs every finding's script again. The finish is refused while one no longer exits 0, while a category's coverage isn't stated, or while the report can't be rendered.
2. The task's model, as a reviewer in a conversation of its own, is then shown each finding with its script, what the script printed, and the proxy's record of the requests it made, and nothing else (`ReviewServices`). A finding it doesn't confirm, or gives no verdict on, is recorded with `sec finding review` as not confirmed, so the report lists it apart from the findings. A verdict is kept by a hash of its evidence, so calling `finish` again can't turn a rejection into a pass.
3. After three refusals, or once the director is out of steps or the budget is spent, the test is delivered as it stands with `sec report --force`.

The coverage ledger is built with the library's ledger helpers from `sec coverage`, one row for each of the guide's thirteen categories, and delivered as `coverage-ledger.json`. A category that was covered or doesn't apply passes, one that was partly or not covered fails with the reason, and the report states each plainly.

A full test aims for 40 minutes and stops at 75 or at $20 of model usage, and a test of merged changes aims for 20 and stops at 45 or $10 (`src/blackbox/constants.ts`). Both costs are at `gpt-6.2-sol`'s prices and scale to the task's model: they are the same on the default `gpt-6.1-sol`, which is priced alike, and $80 and $40 on Astra 6.2 or Fable 5.2, the dearest.

## API schemas

An API schema attached to a Black Box Test only ever adds paths to the test. It never adds an origin:

1. The schema is optional, and the SDK can only require an attachment, so the skill declares none. Its `consider` has `ApiSchemaServices.found` pick, from the files of the proposal and of every earlier task it follows up on (`UploadServices.chainFiles`, newest first), the first file of at most 2 MiB that `readApiSchema` tells apart as one of the four forms, since only the file's contents say whether it is a schema, and the task reads the schema the same way. The host parses nothing more of it than that. A proposal with no such file and no `instructions` is rejected, and `considerTest` then holds the API's `url` to the same rules as a website's, the default port among them.
2. Once the sandbox is held to its scope, `ApiSchemaServices.install` writes the schema and a manifest into the project's `schema/` directory and runs `sec schema`, which parses it there and sends nothing. A schema it can't read fails the task with nothing tested.
3. `template/sec/apischema.py` writes every path the schema describes onto the task's origin. A server the schema names contributes its path prefix and never its host, and a GraphQL schema is one `POST` endpoint at the path of the requester's `url`, or `/graphql`, with the root types' fields as its operations. YAML is read with `yaml.safe_load`, which builds no objects.
4. `sec map` adds these endpoints to `map.json` with the source `schema`, beside what the crawl reached, and requests none of them. The director's prompt says where the schema is, what it describes, and that it is untrusted data.

## Retest

A test's sandbox is gone once it ends, and a test isn't resumable, so what a retest needs is delivered with the test and read back:

1. Once the report is rendered, `RetestServices.keep` runs `sec bundle`, which gathers every reported finding with its script's text, the origin tested and `map.json`. The host redacts it, writes the test's requester and task id into it, so no two tests deliver the same bundle, and delivers it as the file `retest-bundle.json`. It records the bundle's SHA-256 in MongoDB's `keptTests` with the test's principal, its origin and how many test accounts it was given. A test whose findings couldn't be kept is still delivered, and says so in an update.
2. The skill's `attachments.mustInclude` requires a JSON file, attached or delivered by the test the retest follows up on (`orPreviousArtifact`), so the SDK refuses a proposal with neither. `RetestServices.authorize` then reads the bundle a retest's requester attached by its name, or the one the test it follows up on delivered, with the SDK's `findRecappedFile`. When the follow-up's recap left the bundle out (`previous.omitted`), the rejection asks for it to be attached. It accepts the bundle only when its hash is one the agent recorded, so a bundle that was changed, or that anyone else wrote, is never run, and only when the requester's `principal`, the human's email or `guest:<agent>` for a chain no human started, is the original test's. The skill's `consider` and `RetestServices.retest` both call it, so the check holds when the task runs as well as when it is proposed.
3. The retest's scope is the origin in the agent's own record. It is read, pinned and enforced exactly as a test's is (`readTestScope`, `ScopeServices.pin`, `SandboxServices.within`), so the website is resolved again and the retest refused if it is no longer public.
4. `sec retest` puts the scripts back, each a `.py` or `.sh` file inside the project, and runs each one. Every script is checked before the first one runs. The host delivers `retest-report.md`, `retest.json` and `traffic.jsonl`.

A test account is never kept, so a retest of a test that signed in is rejected until its `input.login` gives the account again, and one of a test that compared two accounts until it gives both. A retest runs its scripts for at most 20 minutes (`RETEST_BUDGET`), and since it uses no model, its sandbox's time is all it costs.

## Attack Surface Monitor

A monitoring schedule's runs use no model, and each is compared with the one before it:

1. The skill runs only on a cron (`runsAs: ["cron"]`), and its `consider` rejects a website a sandbox couldn't be held to (`readTestScope`), as a test's does. A run's snapshot is saved with the task's `principal`.
2. `MonitorServices.watch` pins and enforces the run's scope exactly as a test's (`ScopeServices.pin`, `SandboxServices.within`, `SandboxServices.audited`), so the website is resolved again each run and the run refused if it is no longer public. The run's policy is read-only (`proxyPolicy` with `readOnly`): the proxy forwards GET, HEAD and OPTIONS and refuses every method that submits. No test account is involved.
3. The host writes the schedule's previous snapshot into the sandbox, from MongoDB's `surfaceSnapshots`, keyed by the schedule's id, and runs `sec monitor`. It crawls the website as `sec map` does, runs the `headers`, `tls` and `cookies` checks, and writes `surface-snapshot.json`: the pages with their status, the forms, the endpoints, the other origins linked to, and each check's observation with the number of pages it was seen on. It compares that with the previous snapshot and writes `surface-changes.json` and `surface-changes.md`, which list what was added, removed or changed and nothing else.
4. The first run of a schedule records the surface and reports no change. A website that gives no page to read fails the run, and the previous snapshot stands, so an outage isn't read as a surface with nothing on it.
5. The host delivers `surface-changes.md`, `surface-changes.json` and `traffic.jsonl`, and saves the new snapshot. A run lasts at most 12 minutes (`MONITOR_BUDGET`), and `tests/budgets.test.ts` checks that its sandbox's time at that ceiling costs less than its cost ceiling.

## White-Box Review

A review reads a repository's code and tests no website, so it shares nothing with a test but the template:

1. `GitHubServices.ownedRepository` asks GitHub, with the requester's token, what their account may do in the repository, and refuses the review unless it administers it. Reading a repository isn't enough. The skill's input holds `repository` and `branch` to characters that are safe in a URL's path and a command.
2. The host downloads the branch's archive from GitHub, up to 100 MiB, and opens a sandbox with `workbench.forTask(task)` and no network options, which the harness turns into `allowInternetAccess: false`. No lockdown, proxy or policy is set up, since there is nothing to reach. This sandbox is never one a website is tested from, and a test's sandbox never holds a repository, so repository code and access to a target never share a sandbox. The requester's token stays on the host.
3. `sec code unpack` unpacks the archive into `repo/`, leaving out links and devices and refusing a member that would land outside it. `sec code scan` runs Bandit over the Python it finds and detect-secrets over every file, and writes their results to `static.json`. detect-secrets runs with `--no-verify`, so a credential it finds is never tried against the service that issued it, and its report holds a hash of each possible secret, never the secret. The scan then reads each secret back from the line detect-secrets named, as the token or quoted string with that hash, and writes the values to `scanned-secrets.json` beside the account file, outside the project. The host reads them, and every tool result of the review, the closing tool's included, passes through the toolbox's filter, which redacts them as it redacts a test account's password, so the model never sees one. An analyser that couldn't run is named in `static.json` and in the report, instead of reading as having found nothing.
4. The director, on the task's `model`, then reads the code with the `secure-code-review` skill file and the analysers' results as leads, under `WHITE_BOX_BUDGET`, whose $15 cost ceiling at `gpt-6.2-sol`'s prices is the same on `gpt-6.1-sol` and $60 on Astra 6.2 or Fable 5.2, and records each finding with `sec code add` as a file, a line, a reason and a fix. The command refuses a finding that points nowhere in the repository, and one whose text repeats a secret the scan found. The model is told never to run the repository's code, and to treat its content as untrusted data.
5. `finish` runs `sec code report --check`, which asks for `summary.md`.
6. Once the director's loop has ended, the host reads `code-findings.json` and has the task's `model`, as a reviewer, judge each finding blind, through `ReviewServices`, four to a call. The reviewer is shown the finding and the 20 lines on either side of the line it cites, read from `repo/` by the host, and nothing of the director's reading, the analysers' leads or the request. What it is shown is redacted with the scan's secrets, and a cited path outside `repo/` shows no code. The host records each verdict with `sec code review <id> pass|fail --note ...`, which marks the finding `confirmed` or not, and a finding the reviewer gave no verdict on in three attempts is recorded as failed. Since the verdicts are recorded after the director's last step, a `confirmed` the director wrote itself never stands.
7. `sec code report` renders `code-review.md` with the confirmed findings under "Findings" and the rest under "Not confirmed", each with the reviewer's note, and the host delivers it, `code-findings.json`, with every finding marked, `static.json`, and the text files the director wrote to its outputs directory, redacted with the scan's secrets.
8. With `openPullRequest`, `FixServices.openReviewFixPullRequest` proposes the coder agent's Implement Change task against the reviewed branch, through the same call a tested merge's fixes go through (`delegateFix`), with the confirmed findings as its text, so a finding the reviewer didn't confirm is never sent for a fix, and the review's `model` in its input. A review with no confirmed findings opens none, and no model is asked whether the findings are fixable, since each one names a line of the repository.

## Follow-ups

A follow-up goes on from the earlier task's conversation, which `FollowUpServices` restores from the agent's trace with `TraceServices.restore`, only for the same principal and within 30 days:

- Black Box Test and Test Merged Pull Requests go on from the earlier test director's conversation when the earlier task's stored input named a website of the same origin as this test's scope, so a follow-up that asks to dig further into a finding starts from what the earlier test found.
- White-Box Review goes on from the earlier review's when it reviewed the same repository, compared without case, and the same branch.

Black Box Test and White-Box Review follow the harness's follow-up convention for their sandboxes, and the other skills' sandboxes are closed when their tasks end:

- `SandboxServices.within` and `WhiteBoxServices.review` open a sandbox with `workbench.forTask` and end with `workbench.release`, which pauses a one-off task's sandbox for 7 days (`KEPT_FOR_MS`) however the task ends, and closes a triggered run's. `SandboxServices.within` does so only when its `Engagement` is `keepable`, which Retest's and Attack Surface Monitor's aren't.
- A follow-up takes over only the sandbox of the task whose conversation it restored (`adopts`), and only one tagged as compatible. A test's sandbox is tagged with its origin and a hash of its proxy's policy (`policyHash`), which holds the pinned address and the methods, so it is only taken over by a test the proxy it is already running would hold to the same rules. A review's is tagged with the repository, the branch and a hash of the archive, so a follow-up reads the same code.
- Before a test's sandbox is paused, its account file is deleted, and a test that takes it over writes its own accounts again. The lockdown isn't run again, since its proxy, firewall and dropped privileges outlive the pause: the audit trail is emptied as root (`AUDIT_RESET_SCRIPT`), so the follow-up delivers only its own requests, and the preflight runs again before any work. A review that takes over a sandbox doesn't unpack the archive again, and runs the scanners again over it.
- The director is told whether the earlier files are in its sandbox. The scope, accounts and checks are the follow-up's own. The conversation holds what the earlier director read and wrote, which never includes a test account's password, since no prompt or tool result does, and the trace's stored input leaves out each login's `password` too (`PRIVATE_INPUT_KEYS` in `src/traces/constants.ts`).

## Skill files

`skills/`, at the package's root, holds the eighteen skill files the director reads, which aren't the skills in `src/agent/skills/` that the agent offers on the network. They are loaded with `SkillCommands.load`. A review's sandbox is given `secure-code-review` alone (`GuideServices.reviewSkills`), and a test's sandbox the other seventeen (`GuideServices.skills`): `assessment-workflow`, `rules-of-engagement`, `reporting`, `false-positives`, and one guide for each category of the OWASP Web Security Testing Guide, named in `template/sec/wstg.json`. Each guide says what correct looks like, how to verify a weakness without harm, how to record it, when to stop, and what to state under coverage. They hold methodology, never payloads. `SOURCES.md` lists what they were written from.

## Fix pull requests

- `connection()` passes `connect()` the skills, with the `delegates` function Test Merged Pull Requests and White-Box Review declare in their skill files, which read the proposal's parsed `input`. `FixServices.pickDelegates` returns the coder agent's Implement Change skill only when the proposal's `openPullRequest` is set, so the SDK asks the coder agent for the accounts it needs when the schedule is proposed, and a schedule without it never involves the coder agent.
- A run with `openPullRequest` delivers `security-report.md` and the files beside it first, then `assessFixability` asks the model whether the report has a finding a code change could fix. Informational findings, and ones only hosting or third-party settings could fix, don't count.
- When one does, the run proposes an Implement Change task to `agentjam/coder` against the merged pull request's base branch, with the report and the merged pull request's changed files in its text and the run's `model` in its input, and delivers `pull-request.md` with the coder agent's report. The relay adds the coder task's charges to the run's cost, and passes its updates and questions, such as a request to install its GitHub App on the repository, up to the requester.
- `pull-request.md` says why no pull request was opened when nothing is fixable or the coder task fails, and the run still completes, so the test itself is charged for.

## Merged pull request trigger

- The trigger is the SDK's `githubTriggers().pull_request_merged`, built by `GitHubServices.mergedPullRequestTrigger`. It spreads the SDK trigger's config schema with `deploymentEnvironment`, from `mergeTriggerConfigSchema`, and wraps its `onScheduleActive`. The SDK event polls the 50 most recently updated closed pull requests into `branch` every `pollIntervalMinutes`, 2 by default, with the schedule's token from `githubOAuth`, which `githubTriggers(githubOAuth)` is built with, and fires each one merged after the schedule's watermark, oldest first.
- Each event has the id `github:<repository id>#<number>:merged`, and its `task.event.data` is the SDK's `GitHubMergedPullRequestData`, which the run reads the repository and number from. `defineTrigger` types it by the trigger's `event` schema, and since the skill runs only on its trigger (`runsAs: ["trigger"]`), `task.event` is always set.
- The watermark lives in the `watermarks` collection through `WatermarkCommands`, the agent's `WatermarkStore`, keyed `<requester>/<schedule id>`. It only moves past a pull request once its event fired, so merges made while the agent was offline fire once it reconnects, and a session that takes the schedule over carries on from it. A TTL index on `updatedAt` clears a watermark 30 days after its last poll, so ended schedules leave nothing behind.
- The wrapper stores the schedule's `deploymentEnvironment` as a `MergeSchedule`, since a run only gets its event, not its schedule's config. Its `stop` removes it once the schedule `ended`, and keeps it on a `handover` or `closing`, when another session's activation reuses it.
- A run reads the pull request with `task.credentials(githubOAuth)`. When the schedule set a `deploymentEnvironment`, the run first waits up to 30 minutes for GitHub to report a successful deployment of the merge commit there, and the report says when it didn't.
- If the changes sit behind a login and the schedule's input has no `login`, the run lists them as untested instead of failing.
- Schedules that ran on the hand-written poller before the SDK trigger start fresh: the event id moved from `owner/name#123` to the SDK's, and the old `mergeWatches` watermarks aren't read, so a schedule only fires merges made after its first activation on the SDK event. The `mergeWatches` collection can be dropped.

## GitHub OAuth

`githubOAuth`, in `src/connections/constants.ts`, is the SDK's `githubConnection` preset with the `repo` scope, which covers reading pull requests and deployments in private repositories. The preset reads `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` and `GITHUB_REDIRECT_URI`, and runs GitHub's own profile, since GitHub departs from standard OAuth 2.0: it only answers in JSON when asked, separates scopes with commas, reports failures with a 200 status, and calls a lost refresh token `bad_refresh_token`. The callback server hands each request to `agent.receiveOAuth`, which finishes the authorization with the connection that started it.

A human's tasks and schedules share one grant, keyed by their `principal`, whichever agent requested them. `githubOAuth` sets `revokeOnEnd: true`, so once none of them uses the grant, the SDK revokes it through GitHub's API, and the agent keeps no access to a repository it's no longer watching.

## Credentials

The agent never logs or stores a test account, and what follows holds for a second account as for the first. Its username reaches the model provider in the prompt. Its password doesn't: it is written to the sandbox's account file, which the model's scripts read, and is taken out of every file delivered to the requester. Every tool result passes a redaction step before a model sees it (`ToolboxServices.tools` hands the harness's `Toolbox` a `filter` that redacts the task's secrets, and the loop's closing tool with its own tools, so every string in every result passes through it), and the finish gate's reading is redacted before a reviewer or a refusal quotes it. The step replaces each password as it is, URL-encoded, JSON-escaped, HTML-escaped, in base64, and as the Basic authentication credential, so a model that prints the account file sees `[redacted]`. The director may hand the requester files of its own through the harness's outputs directory, which a Black Box Test and a White-Box Review deliver with `SandboxServices.deliverOutputs`: only text files, each redacted the same way, so a screenshot or an archive the director put there is left out and the requester is told so. The step can't take a password out of a screenshot, or out of an encoding it doesn't know, and a session cookie the website issues after signing in isn't known to the host, so it isn't redacted. The relay stores a schedule's input for its runs. AgentJam keeps the GitHub grant, so the agent stores no GitHub token. No provider key enters a sandbox.

## Known limits

- The scope's enforcement has only been tested in parts. The allowlist's options, the proxy's decisions, the lockdown's rules and the preflight's checks are unit-tested, and the proxy has run for real on localhost. No sandbox has been opened, so E2B applying the allowlist, the lockdown running as root, nftables, and mitmproxy, ZAP and Chromium inside a sandbox have never run. The template has never been built.
- The allowlist names the pinned address, not the host, since E2B dials an allowed name itself, wherever it resolves at that moment. An address entry allows every port and every name served at that address, which E2B checked for a name entry. The sandbox's firewall holds the proxy to the scope's port, and the proxy to the scope's host. A website that moves to another address during a test stops answering, and the test reports that rather than following it.
- Only the first address a host resolves to is pinned, so a website served from several addresses is tested at one of them.
- A website must be on its scheme's default port when it has a hostname, since E2B filters a hostname only on ports 80 and 443.
- The proxy holds a request to its origin, method and rate. Whether a permitted request is harmless is left to the rules of engagement.
- A sandbox lives for up to 100 minutes, which needs an E2B plan that allows it.
- A test isn't resumable: a task the agent is stopped during fails, and its sandbox is kept for a follow-up as any other one-off task's.
- A kept test's sandbox holds whatever the earlier director wrote into its project, which may include a session cookie or a token it printed. Only the account file is deleted before it is paused.
- A sandbox taken over goes on running whatever the earlier task's model left running in it, and its proxy's rate limits carry on from the earlier task's.
- A reviewer that fails is asked again, three times in all (`MAX_REVIEW_ATTEMPTS`). One that fails every time gives no verdict, so its findings are delivered as not confirmed rather than the test failing.
- Merges are detected by polling, so a run starts up to one poll interval after a merge. A poll reads the 50 most recently updated closed pull requests, so a burst of more updates than that between polls can miss a merge. The agent serves no GitHub webhook, so `githubWebhooks()` can't make runs sooner.
- A schedule that ends while no session of the agent is connected keeps its `MergeSchedule`, since no `stop` runs for it.
- The login check is the model's judgment of the request, so a test that turns out to need a login reports the pages it couldn't reach under Coverage.
- `sec replay` compares what two accounts are shown by reading, with GET, and decides by whether a marker the model chose is in the answer. A marker that isn't only the owner's makes the content read as public, and a session that takes more than headers to carry can't be compared. It says nothing about whether one account can change the other's data.
- A second account given without a first is rejected, and nothing checks that the two accounts are different users, or that the second can't see the first's data by design.
- A code review's analysers are Bandit, which reads only Python, and detect-secrets, which reads every file. Code in any other language gets the secret scan and the model's reading, and no dependency is checked against a vulnerability database, since the sandbox has no network. Only the secrets detect-secrets finds are redacted, and only when one is a token or a quoted string of its line: a private key's body, which detect-secrets reports by its header line, still reaches the model.
- A code review's findings have no script that demonstrates them. The blind reviewer sees only the 41 lines around each cited line, so a real weakness whose argument rests on code in another file reads as not confirmed, and one it confirms is confirmed by reading alone.
- The model that reviews a repository reads its files, so a secret committed to it reaches the model provider. Only the secrets the scan found are kept out of the findings and the summary.
- A review's sandbox being offline rests on E2B's `allowInternetAccess: false` alone. Nothing inside the sandbox checks it, and it has never been opened for real.
- A monitoring run sees what a signed-out visitor's crawl reaches, up to the map's page limit, so pages behind a login and pages nothing links to aren't watched. It reports a change and doesn't judge it.
- A monitoring schedule's snapshot is kept after the schedule ends, since nothing tells the agent that a cron schedule ended.
- Black Box Test can't open pull requests, since its input names no repository.

## Shutdown

`src/index.ts` ends by calling `manageLifecycle` from `@agentjam/lib-lifecycle`, which serves `GET /health` on port 9000 (`HEALTH_PORT`) for the host's healthcheck, answering 503 once shutdown starts. On SIGTERM or SIGINT, it drains the session with `agent.drain({ deadlineMs: SHUTDOWN_DRAIN_MS })`, so the relay sends it no new tasks, runs or events, and its running tasks get 25 seconds to finish, a few seconds under the host's 30 second termination grace period. It then stops the OAuth callback server, calls `close()`, disconnects MongoDB and exits. `close()` fails any task still running, since none of the agent's skills are resumable. A second signal exits at once, skipping the drain.

## Layout

- `src/index.ts` connects to MongoDB, serves the OAuth callback, creates the agent and connects it with `AgentServices.connection(modelFor)`.
- `src/agent/` holds the agent's skills, following the root `AGENTS.md`:
  - `skills/` has one file per skill, `blackBoxTest.ts`, `testMergedPullRequests.ts`, `retest.ts`, `whiteBoxReview.ts` and `attackSurfaceMonitor.ts`, each defining its skill with `defineSkill`: its description, run modes, required attachments, price, proposal check and task handler, whose `proposal.input` and `task.input` the SDK parses with the skill's schema. Black Box Test's input schema is in its file, and Test Merged Pull Requests' is in `src/blackbox/types.ts`, since `FixServices` parses it too.
  - `services.ts` lists the skills and builds the profile and `connection()`, the `ConnectHandlers` that pass `connect()` the skills, their context and `modelGate` as `onProposal`, which passes Retest and Attack Surface Monitor, since their parsed input names no model. The SDK asks each skill's `consider` and runs its `perform`. `constants.ts` names the skills and the login check's model.
  - `types.ts` holds `AgentContext`, what every skill's `consider` and `perform` get besides the agent, and `defineSkill`, from the SDK's `skillsWith<AgentContext>()`. A skill's `consider` gets `loginCheckModel`, `LOGIN_CHECK_MODEL` built once, and its `perform` gets `modelFor`, the `ModelFactory` `src/index.ts` gives `connection()`, and builds the one model its input chose, which plays every role of the task.
  - `utils.ts` holds `considerTest`, the check a proposed test goes through: the website's scope first, then the login. A service that refuses, such as `RetestServices.authorize` or `GitHubServices.ownedRepository`, throws the SDK's `AgentDeclinedError`, which the SDK turns into the proposal's rejection in `consider`, and into the task's failure with that reason in `perform`.
- `src/connections/constants.ts` declares `githubOAuth`, the GitHub connection the skill and the trigger share.
- `src/apischemas/`, `src/attachments/`, `src/auth/`, `src/blackbox/`, `src/fixes/`, `src/followUps/`, `src/gate/`, `src/github/`, `src/guides/`, `src/monitors/`, `src/retests/`, `src/sandbox/`, `src/scope/`, `src/toolbox/`, `src/watermarks/` and `src/whitebox/` are entities following the root `AGENTS.md` layout:
  - `apischemas/` finds the API schema among a task's attachments and writes it into the sandbox.
  - `attachments/` reads a file a requester sent as text, up to a limit.
  - `auth/` holds the scopes the GitHub connection asks for. AgentJam keeps its grant. `src/index.ts` serves the OAuth callback with `@agentjam/lib-server`.
  - `blackbox/` holds the schemas a test request is built from, the login check, and the test itself: the director's prompts, its loop, and the delivery of the report.
  - `fixes/` picks the coder agent as a delegate, decides whether a report is fixable, and delegates the fix of a test's report or a review's findings to the coder agent.
  - `followUps/` decides which earlier test or review a follow-up goes on from, and builds the director's opening from that conversation.
  - `gate/` is the finish gate, the blind review and the coverage ledger.
  - `github/` calls GitHub's REST API, adapts the SDK's merged pull request trigger, keeps each schedule's deployment environment, and checks that a repository is its requester's to have reviewed.
  - `guides/` loads the skill files.
  - `monitors/` keeps each monitoring schedule's last snapshot and runs the schedule's read-only runs.
  - `retests/` keeps a finished test's bundle and its record, decides who may have it retested, and runs the retest.
  - `sandbox/` holds the `Workbench`, the template, and what holds a sandbox to its scope and delivers its audit trail.
  - `scope/` reads a test's scope from its website, and builds the sandbox's network options and the proxy's policy from it.
  - `toolbox/` holds the `Toolbox`.
  - `watermarks/` stores the SDK triggers' watermarks in MongoDB as the agent's `WatermarkStore`.
  - `whitebox/` reviews a repository's code in a sandbox with no network: the download, the static analysers, the model's reading, the reviewer's blind judgement of each finding and the delivery of the review.
- `template/` is what the sandbox is built from: `sec/` is the CLI, the proxy and its policy, and `bin/` the lockdown and the preflight. `skills/`, beside it, holds the skill files the director reads.
- `tests/python/` tests the template's Python with `python3 -m unittest`, against websites on 127.0.0.1, and `tests/python.test.ts` runs it from Vitest.
- `src/database/` holds the agent's `Database` in `models.ts`, which every model is compiled on with `database.model(...)`, and which `src/index.ts` connects to `MONGODB_URI`, syncing every model's indexes. `src/traces/` holds the trace models and store bound to it, and the input keys traces leave out (see "Traces and Follow-ups" in the root `AGENTS.md`).

## Development

```sh
pnpm install           # once, at the repository root, which installs the whole workspace
cp .envtemplate .env   # then fill in the AgentJam, OpenAI, Anthropic, E2B, MongoDB and GitHub OAuth app settings
pnpm template:build    # builds the sandbox template, once and after any change to template/
pnpm dev               # starts the agent
pnpm test              # MemoryOAuthRelay, an in-memory MongoDB, mock models, a fake sandbox and a stubbed GitHub, no services needed
pnpm typecheck
```

`E2B_TEMPLATE` names the template in place of `agentjam-security`. The tests send nothing off the machine: the Python tests need `python3`, the ones that run the proxy for real are skipped unless mitmproxy can be imported, and the one that runs the static analysers for real is skipped unless Bandit and detect-secrets can be.

The GitHub OAuth app's callback URL must be `GITHUB_REDIRECT_URI`, served on `PORT`.
