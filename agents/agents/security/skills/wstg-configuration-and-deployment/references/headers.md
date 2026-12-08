# Response headers, one by one

For each header: what it protects, what an acceptable value looks like, and when its absence is worth a finding. `sec check headers` reports what each mapped page sent, so this is a guide to reading `checks.json`, not a list of requests to make.

## Content-Security-Policy

- **Protects against** script and other content running in a page from a source the application didn't intend, and limits the damage when output encoding fails somewhere.
- **Acceptable**: a policy that names where script may come from without allowing inline script or any source. Policies built on a per-response nonce or on hashes are the strongest. `object-src 'none'` and `base-uri 'none'` (or `'self'`) close two common gaps.
- **Weak**: a policy containing `'unsafe-inline'` or a bare `*` for script, or one sent only as `Content-Security-Policy-Report-Only`, which blocks nothing.
- **Matters on** every HTML page. It does not matter on JSON, images or stylesheets.
- **Note**: a policy is defence in depth. Its absence makes a script-injection weakness worse and is not that weakness.

## Strict-Transport-Security

- **Protects against** a visitor's first request, or a link someone gave them, going over plain HTTP.
- **Acceptable**: a `max-age` of at least a year, with `includeSubDomains` where every subdomain is served over HTTPS.
- **Weak**: a `max-age` of a few minutes or hours.
- **Matters on** every response of an HTTPS origin. It means nothing on an HTTP response, and browsers ignore it there.

## X-Content-Type-Options

- **Protects against** a browser guessing a response's type from its content, which can turn an uploaded file or an API answer into script.
- **Acceptable**: `nosniff`.
- **Matters most on** responses whose content users can influence. It should be sent everywhere.

## Framing: frame-ancestors and X-Frame-Options

- **Protects against** the page being drawn inside another site's page, where a visitor can be led to click on it without knowing.
- **Acceptable**: `frame-ancestors 'none'` or `'self'` in the content security policy. `X-Frame-Options: DENY` or `SAMEORIGIN` is the older equivalent, and either one is enough.
- **Matters on** pages where a signed-in user can do something. A static marketing page that can be framed is rarely worth more than a note.

## Referrer-Policy

- **Protects against** the full address of a page, including anything sensitive in its query string, being sent to other sites the page links to or loads from.
- **Acceptable**: `strict-origin-when-cross-origin` (the default in current browsers), `same-origin` or `no-referrer`.
- **Weak**: `unsafe-url` or `no-referrer-when-downgrade`.
- **Matters on** pages whose addresses carry tokens or identifiers. Putting those in addresses at all is the larger problem.

## Cache-Control

- **Protects against** a private response being kept by a shared cache or by the browser, and shown to the next person.
- **Acceptable** on private responses: `no-store`.
- **Matters on** signed-in pages and API answers carrying personal data. Public, static content should be cacheable.

## Cross-origin isolation: COOP, COEP, CORP

- **Protects against** another site holding a reference to the page's window, or loading its resources into its own context.
- **Acceptable**: `Cross-Origin-Opener-Policy: same-origin` on pages with sensitive content. The other two are needed only for applications that use features requiring isolation.
- Absence is informational for most applications.

## Permissions-Policy

- **Protects against** the page, or anything framed in it, using the camera, microphone, location and similar features.
- **Acceptable**: a policy that turns off the features the application doesn't use.
- Absence is informational unless the application frames content from others.

## Headers that should be absent or uninformative

- `Server`, `X-Powered-By`, `X-AspNet-Version` and similar: a product name is acceptable, an exact version isn't needed by any visitor.
- `X-XSS-Protection`: obsolete. Its presence is not a protection, and its absence is not a finding.
- `Public-Key-Pins`, `Expect-CT`: deprecated. Presence is worth a note to remove them.

## CORS headers

Covered in `wstg-client-side`, since their effect is in the browser. In short: `Access-Control-Allow-Origin` should name specific origins from an allowlist the server holds, never echo back whatever `Origin` was sent, and never be combined with credentials for an origin the application doesn't trust.
