# Skill sources

The skills in `skills/` were distilled from the repositories below. Each was read at the commit named, as reference text only: nothing in them was run, and no passage was copied. Every skill is rewritten in the factory's own words, for the factory's own tools, files and sandbox.

## Repositories read

### wshobson/agents

- **Repository:** https://github.com/wshobson/agents
- **Licence:** MIT, copyright 2024 Seth Hobson.
- **Commit read:** `c96b5f6552dba32e4492307493ee613581430715`, of 2026-11-24.
- **Files read:**
  - `plugins/incident-response/skills/postmortem-writing/SKILL.md` and `references/details.md`
  - `plugins/agent-teams/skills/parallel-debugging/SKILL.md` and `references/hypothesis-testing.md`
  - `plugins/incident-response/agents/incident-responder.md`
  - `plugins/distributed-debugging/agents/error-detective.md`
  - `plugins/operating-kit/agents/prod-logs-health-check.md`
- **Skills that drew on it:**
  - `postmortem-writing`: the sections of a postmortem, the timeline, and writing about systems rather than people.
  - `root-cause-analysis`: stating competing hypotheses, what evidence would support or refute each, and sorting causes by kind.
  - `incident-triage`: sizing an incident first, and pulling from the symptom outwards.
  - `log-analysis`: looking for the first occurrence, what is new, and what correlates across services.

### obra/superpowers

- **Repository:** https://github.com/obra/superpowers
- **Licence:** MIT, copyright 2025 Jesse Vincent.
- **Commit read:** `22f0b463e7a5e579904dd6211a520321035526f7`, of 2026-11-03.
- **Files read:**
  - `skills/systematic-debugging/SKILL.md` and `root-cause-tracing.md`
  - `skills/verification-before-completion/SKILL.md`
  - `skills/writing-plans/SKILL.md`
- **Skills that drew on it:**
  - `root-cause-analysis`: finding the cause before proposing a fix, one hypothesis at a time, tracing a failure back to where it began, and claiming only what a command just showed.
  - `feature-planning`: steps small enough to check on their own, each naming what it changes and how it's verified.

### Fission-AI/OpenSpec

- **Repository:** https://github.com/Fission-AI/OpenSpec
- **Licence:** MIT, copyright 2025 FISSION AI INC.
- **Commit read:** `f1cd852f4edce22b8df9548a4df889172ca8ff25`, of 2026-11-24.
- **Files read:**
  - `docs/writing-specs.md`
  - `schemas/spec-driven/templates/spec.md`, `tasks.md` and `proposal.md`
- **Skills that drew on it:**
  - `feature-planning`: writing a requirement as observable behaviour with a scenario that can be judged, and keeping what is out of scope and what is still open apart from the requirements.

## Written without a fetched source

- **`query-languages` and its references** for Datadog, Splunk, PostHog and Sentry describe the queries the factory's own adapters send, read from `src/logs/adapters/`, `src/telemetry/adapters/` and `src/sentry/`, together with general knowledge of each provider's query language. No provider documentation was fetched for them, so check a reference against the provider's own documentation before relying on a construct the adapters don't use. The provider documentation the adapters were built from is listed under "References" in `AGENTS.md`.
- **`metric-analysis`** is written from general knowledge and from what the factory's `queryMetric` and `obs` produce.
- **`log-analysis/references/duckdb-recipes.md`** holds recipes written for the files the pull tools write. Each one was run with DuckDB 2.0.1 on sample evidence files before it was kept.
- **`root-cause-analysis/references/hypothesis-ledger.md`** documents the factory's own ledger, as `src/investigation/` checks it.

## Background reading

Google's Site Reliability Engineering books, "Site Reliability Engineering" and "The Site Reliability Workbook", are the background for two ideas the skills use: watching traffic, errors, latency and saturation in `metric-analysis`, and the blameless postmortem in `postmortem-writing`. Their text was not fetched for this work, and nothing here quotes them. Those parts are written from general knowledge of the books.
