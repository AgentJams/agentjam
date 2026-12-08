# What to look for at each use of input

Each entry gives the use, what goes wrong, and what the safe form looks like. A match is a lead: confirm the input reaches it and that nothing on the way makes it safe.

## Interpreters

- **SQL and other queries.** Input joined into a query string, an ORM's raw or unsafe method, or a column or sort name taken from the request. Safe: bound parameters, and names chosen from a fixed list.
- **Shell.** Input in a command string, or `shell: true`. An argument that starts with `-` can also become an option. Safe: an argument array with no shell, and `--` before values.
- **Templates and HTML.** Input rendered unescaped (`dangerouslySetInnerHTML`, `v-html`, `| safe`, `innerHTML`), placed in an `href` or `src` that accepts `javascript:`, or used as the template itself. Safe: the engine's escaping, and a scheme check on URLs.
- **Deserializers and evaluators.** `eval`, `pickle`, YAML's unsafe loader, or an object merged key by key so `__proto__` is writable. Safe: a data-only format parsed into a schema.
- **Headers and logs.** Line breaks in input that ends up in a header, a log line or an email. Safe: strip or encode them.

## Files and network

- **Paths.** Input used in a path, where `..` or an absolute path leaves the intended directory, including names inside an archive being unpacked. Safe: resolve the path, then check it is still under the base directory.
- **Uploads.** Trusting the client's file name, type or size. Safe: generate the name, check the content, cap the size, and store outside anything that executes or serves it as HTML.
- **Outbound requests.** Fetching a URL a caller supplies reaches internal services and the cloud metadata address, also by redirect or by a name that resolves to a private address. Safe: an allowlist of hosts, checked after resolution and on every redirect.
- **Redirects.** Sending a browser to a URL from the request. Safe: relative paths or an allowlist.

## Identity and access

- **Object access.** A record fetched by an id from the request without checking it belongs to the caller or their tenant.
- **Function access.** An admin or internal operation whose route lacks the check its neighbors have, or a check done only in the client.
- **Mass assignment.** A request body copied onto a record, so a caller sets `role`, `ownerId` or `price`. Safe: pick the allowed fields.
- **Sessions and tokens.** A JWT accepted without verifying its signature, algorithm, audience or expiry. A reset or invite token that is guessable, reusable or long-lived. A session that survives a password change.
- **Cross-site requests.** A cookie-authenticated endpoint that changes state without a CSRF defense, or CORS that reflects any origin with credentials.

## Secrets and cryptography

- A key or a token in code, in a fixture that ships, in a log or in an error returned to the caller.
- Home-made cryptography, a fast hash for passwords, a fixed IV or nonce, or `Math.random` for anything secret.
- Secrets compared with `==`, which leaks timing.

## Logic and limits

- **Order.** A flow whose later step can be called without the earlier one, such as confirming an order that was never paid.
- **Numbers.** Negative, zero, fractional or overflowing quantities, prices and balances.
- **Races.** A check and the act it guards in separate steps, such as spending a balance or redeeming a coupon twice in parallel. Safe: one transaction or an atomic update.
- **Abuse.** No bound on how often or how much: login attempts, emails sent, items per request, the size of a body, a regular expression that backtracks on crafted input, an archive that expands.

## Build and delivery

- **Dependencies.** A new package: is it the one intended, pinned, and free of install scripts that run on every machine?
- **CI workflows.** `pull_request_target` or `workflow_run` checking out and running a fork's code with secrets, and `${{ ... }}` from a title, a branch name or a comment placed straight into a `run:` step.

## Chains

Small problems combine. A harmless-looking open redirect plus a token in the URL leaks the token, and a self-only XSS plus a missing CSRF check reaches other users. When you find one weak point, ask what else it puts in reach before you rate it.
