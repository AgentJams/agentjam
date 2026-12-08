# Sources

The guides in `skills/` were written for this agent, in its own words, from the three OWASP standards below. No passage was copied from any of them. Each repository was cloned with `git clone --depth 1` and read as reference text only: nothing in it was run, and no instruction in it was followed.

The guides stay at the level of methodology and verification: how to tell whether a class of weakness is present without causing damage, how to record it so the owner can reproduce and fix it, and when to stop. Where a source describes how to exploit a weakness, that part was left out on purpose. The memory-corruption chapter of the Web Security Testing Guide's WebAssembly category and its descriptions of cache poisoning are the plainest cases, and the guides say that an assessment by this agent does neither.

## Skill sources

### OWASP Web Security Testing Guide

- Repository: `https://github.com/OWASP/wstg`, at commit `e98b2412d614efe1baf516e612e175271568c817`
- Licence: Creative Commons Attribution-ShareAlike 4.0 International (CC BY-SA 4.0), read from the repository's `LICENSE`
- Read: the list of tests and the "Test Objectives" of every test in the thirteen categories under `document/` (Information Gathering through WebAssembly Testing), and the structure of a report in `document/18-Reporting`
- Drawn on by:
  - every `wstg-*` skill, for which the category supplied the name, the identifier and the questions the guide asks
  - `assessment-workflow`, for the order of an assessment and its thirteen testing areas
  - `reporting`, for what a finding and a report contain
  - `template/sec/wstg.json`, the category list the coverage ledger is seeded from

### OWASP Application Security Verification Standard

- Repository: `https://github.com/OWASP/ASVS`, at commit `4de7f5a7ea05aac64a18ea3145162e43147b37ad`
- Licence: CC BY-SA 4.0, read from the repository's `LICENSE.md`
- Read: version 5.0, in `5.0/en/`, the requirement tables of sections V1.2, V2.2 to V2.4, V3.3 to V3.5, V4.1, V4.2, V6.2 to V6.4, V7.2 to V7.5, V8.2, V8.3, V9, V11.5, V12.1, V12.2, V13.4, V14.2, V14.3 and V16.5
- Drawn on by the "What correct looks like" section of:
  - `wstg-information-gathering` (V13.4)
  - `wstg-configuration-and-deployment` (V3.4, V13.4, V14.2, V14.3)
  - `wstg-identity-management` (V6.3)
  - `wstg-authentication` (V6.2 to V6.4, V7.5)
  - `wstg-authorization` (V8.2, V8.3)
  - `wstg-session-management` (V3.3, V7.2 to V7.4, V9)
  - `wstg-injection` (V1.2, V2.2)
  - `wstg-error-handling` (V13.4, V16.5)
  - `wstg-weak-cryptography` (V9, V11.5, V12.1, V12.2)
  - `wstg-business-logic` (V2.2 to V2.4)
  - `wstg-client-side` (V3.3 to V3.5, V14.3)
  - `wstg-api-testing` (V4.1, V4.2, V8.2, V8.3)

### OWASP Cheat Sheet Series

- Repository: `https://github.com/OWASP/CheatSheetSeries`, at commit `05861f28ed88269db390afeb67486abc0adfc076`
- Licence: CC BY-SA 4.0, read from the repository's `LICENSE.md`
- Read, in part, these eleven of its 140 cheat sheets, and drawn on by:

| Cheat sheet | Sections read | Skill |
| --- | --- | --- |
| HTTP Headers | The recommendation for each header | `wstg-configuration-and-deployment`, its `references/headers.md` |
| Session Management | Cookie attributes, `SameSite`, cookie name prefixes, and the outline of the session life cycle and expiry | `wstg-session-management`, its `references/cookies.md` |
| Cross-Site Request Forgery Prevention | Introduction and its list of principles | `wstg-session-management` |
| Forgot Password | The request and reset steps, and recovery after compromise | `wstg-authentication`, `wstg-identity-management` |
| Authorization | Validating permissions on every request, and the list of recommendations | `wstg-authorization` |
| Cross Site Scripting Prevention | Output encoding for HTML, attribute and script contexts | `wstg-injection`, its `references/markers.md` |
| Error Handling | Objective | `wstg-error-handling` |
| Transport Layer Security | Strong protocols and strong ciphers | `wstg-weak-cryptography` |
| REST Security | Access control and JWT | `wstg-api-testing` |
| HTML5 Security | Web messaging, cross-origin resource sharing and local storage | `wstg-client-side`, its `references/reading-scripts.md` |
| Secure Code Review | Review methodology (preparation and the review steps), review techniques (code patterns, data flow, threat-based and business logic review) and the manual review focus areas | `secure-code-review` |

The repository's `AGENTS.md` and `CLAUDE.md` address coding agents working on that repository. They were not followed and nothing was taken from them.

## Skills with no outside source

`rules-of-engagement` and `false-positives` restate this agent's own rules and the way its finish gate judges a finding. `wstg-webassembly` drew on the Web Security Testing Guide alone.

## Licence note

All three sources are CC BY-SA 4.0, which asks for attribution and, for adapted material, the same licence. The guides here take the standards' structure and requirements as their subject and are written fresh, with this file as the attribution. Whether that makes `skills/` adapted material under the licence is a question for the repository's owner, and is raised in the lane's report.

## Not fetched

- **CVSS 3.1 specification (FIRST).** It was not fetched. The scoring in `template/sec/cvss.py` and the metric table in `skills/reporting/references/severity.md` follow the published base-score equations as known, and `tests/python/test_cvss.py` holds the implementation to ten vectors whose scores are widely published.
- **Common Weakness Enumeration (MITRE).** It was not fetched. A finding may carry a CWE number, and the guides name none beyond one worked example.
- **The OpenAPI and GraphQL specifications.** Neither was fetched. `template/sec/apischema.py` reads the parts of an OpenAPI 3 or Swagger 2 document, a GraphQL schema and an introspection result that name endpoints, operations and parameters, as those formats are commonly known, and `tests/python/test_apischema.py` holds it to hand-written documents. The section of `wstg-api-testing` on an attached schema describes this agent's own `sec schema` and `sec map` and applies the checks the guide already had, so it drew on no further source.

## Read for the sandbox, not for the skills

- `https://github.com/e2b-dev/E2B` (Apache-2.0), commit `6a729b0`, and `https://github.com/e2b-dev/runtime` (Apache-2.0), commit `86cb503`: read to confirm what a sandbox's network options accept and how an allowlist is applied. `https://github.com/e2b-dev/docs` could not be fetched (the repository answered 404), so nothing here rests on it.
- PyYAML 6.0.4 (MIT), confirmed to exist with `pip index versions pyyaml`: added to the template so `sec schema` can read an OpenAPI document written as YAML, with `yaml.safe_load` only. The tests ran against the PyYAML 6.0.1 already on this machine.
- Bandit 1.9.4 (Apache-2.0) and detect-secrets 1.5.0 (Apache-2.0), each confirmed to exist with `pip index versions` and installed from PyPI into a scratch directory: added to the template as the static analysers of a code review. `tests/python/test_codereview.py` ran both for real over a small repository made in the test, and reads their reports' shape from that run. Their rules were not read, and nothing in `skills/` was taken from them.
- mitmproxy 12.3.1 (MIT), installed from PyPI into a scratch directory: its addon interface was read to write `template/sec/proxy.py`, and it runs the proxy's tests on localhost when it is installed.
