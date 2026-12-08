---
name: wstg-configuration-and-deployment
description: Testing area WSTG-CONF. How to judge the way the application is deployed and configured from outside. Security response headers, transport security policy, permitted HTTP methods, leftover and administrative files, caching of private responses, and how consistently paths are handled.
---

# Configuration and deployment management (WSTG-CONF)

This area is about the platform the application runs on and how it is set up: what the server sends with every response, which methods it accepts, and what was left lying around. Much of it can be read from responses the map already fetched, which makes it the cheapest area to cover well.

## What correct looks like

- Every HTML response sets a content security policy, forbids MIME sniffing, limits who may frame it, and sends a referrer policy. Over HTTPS, a strict transport security policy tells browsers never to fall back to HTTP.
- The server accepts only the HTTP methods the application uses, and answers the rest with 405. TRACE is off.
- No directory listings, backup copies, sample applications, debug endpoints or default administrative consoles are reachable.
- Responses that carry private data tell caches not to store them.
- Headers and error pages don't name exact versions.

`references/headers.md` goes through each header: what it protects, what an acceptable value looks like, and when its absence matters.

## The short pass

1. `sec check headers cookies cors` reads the headers of every mapped page and writes what is missing or weak to `checks.json`.
2. Read `checks.json` and choose what is worth reporting: a missing protection on an HTML page a visitor opens matters. The same on a static file usually doesn't.
3. Send one `OPTIONS` request to the home page and to one API endpoint, and read the `Allow` header.
4. Confirm that `http://` redirects to `https://` when the origin under test is HTTPS, by reading whether `Strict-Transport-Security` is sent. The HTTP origin is a different origin, so it is not requested.

## Going deeper

| Question | How to find out | It is a finding when |
| --- | --- | --- |
| Is the content security policy effective? | Read the policy on the main pages | There is none, or it allows inline script and any source, so it restricts nothing |
| Can pages be framed by another site? | Look for `frame-ancestors` in the policy, or `X-Frame-Options` | Neither is sent on a page with forms or actions a signed-in user can take |
| Which methods does the server say it accepts? | Read the `Allow` header of an `OPTIONS` answer for a page and for an API endpoint. The proxy forwards only the methods `sec scope` lists, so the others can't be sent | `Allow` advertises TRACE, or methods the application has no use for. Say that it was read from `Allow` and not tried |
| Are private responses cacheable? | Read `Cache-Control` on signed-in pages and API answers | A response with personal data lacks `no-store`, or is marked `public` |
| Are there leftovers? | One GET each for a short, fixed list: common backup suffixes of files the map found, a server status page, a default console path | The file or console is served. Stop at the first response that proves it |
| Are directory listings on? | GET the directories the map's static files live in | The response is a generated index of files |
| Are paths handled consistently? | Request one protected page with a trailing slash, with changed letter case, and with an encoded slash | A variant returns the protected content where the plain path redirected to sign-in. Record it under `ATHZ` |
| Does an administrative interface sit on the origin? | Look in `map.json` and `robots.txt` for administrative paths. Request each once, signed out | It answers with anything but a sign-in page or a refusal |

## What not to do

- **Never try to alter what a shared cache stores.** Whether a cache can be made to keep a changed response can only be shown by serving that response to real visitors. Observe the cache headers, note which request inputs change the response, and report the risk from those observations.
- Never sign in to an administrative console with default or guessed credentials. Its being reachable is the finding.
- Do not test other hosts, subdomains or storage buckets the pages refer to. Note them as out of scope.

## Recording

- Category `CONF`. Missing headers are `low` or `informational` on their own. A reachable administrative console or a cacheable private response is `medium` or higher.
- One finding per missing protection, listing the affected pages, with a script that checks one representative page for the header and exits 0 while it is absent. `assessment-workflow/starters/repro.py` is already that script.
- Give the header and an acceptable value in the fix.

## State under coverage

Say which headers were checked and on how many pages, whether methods and leftovers were checked, and that network infrastructure, file permissions, subdomains and cloud storage can't be judged from inside a sandbox held to one origin.
