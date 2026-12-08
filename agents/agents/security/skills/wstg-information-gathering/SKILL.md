---
name: wstg-information-gathering
description: Testing area WSTG-INFO. How to learn what the application exposes before testing it. Its pages, entry points and execution paths, what its server, framework and metafiles reveal, and what its page content leaks, using only read-only requests to the origin under test.
---

# Information gathering (WSTG-INFO)

This area answers "what is there to test, and what does the application give away about itself?" It comes first because every other area works from the map it produces. Everything here is done with read-only requests to the one origin under test. Looking the application up in search engines, certificate logs or other outside sources is outside what this sandbox can do, and belongs under what wasn't covered.

## What correct looks like

- The application reveals no more about its server, framework and versions than its users need.
- Files that describe the deployment rather than serve users (source-control metadata, editor backups, build configuration) aren't served at all.
- Comments, scripts and metadata in pages hold no credentials, internal addresses or notes meant for developers.
- Every entry point the application has is one its owner knows about.

## The short pass

1. `sec map`, then read `map.json`: the pages, the forms with their fields and methods, the endpoints with their parameters, and the links to other origins.
2. `sec check headers content`, then read `checks.json` for what the response headers and page content disclose.
3. Fetch `/robots.txt`, `/sitemap.xml` and `/.well-known/security.txt` with `assess.fetch`. They name paths the owner wanted crawlers to skip, which are worth one read-only look each.
4. Note which technologies the answers name: `Server`, `X-Powered-By`, cookie names, file extensions, generator tags, the shape of error pages.

That is enough to state this category as `covered` for a small application.

## Going deeper

| Question | How to find out | It is a finding when |
| --- | --- | --- |
| Are there entry points the pages don't link to? | Read the scripts the pages load for the paths they call, and request each once | A path answers with something that was clearly not meant to be public |
| Does the application take input the forms don't show? | Compare the parameters in `map.json` with those the scripts send. Note hidden fields and headers the application reads | A hidden field carries a decision the server should make (a price, a role, a user id). Record it under the area it belongs to |
| What does the page source give away? | Search the fetched pages and scripts for comments, addresses, keys and tokens | A credential, a private key, an internal hostname or a developer's note that helps an attacker |
| Is deployment metadata served? | One GET each for a small, fixed list of well-known paths: source-control metadata, an environment file, a dependency manifest, a source map beside a script | The file is served with its real content. Read no further than the first line that proves it |
| Is an exact version disclosed? | Read the headers and error pages | A specific version of server, framework or library is named. It is informational unless that version is known to be unsupported |
| How do requests flow through the application? | Follow one feature end to end (for example sign-up through first use) and note each request and the state it depends on | This is rarely a finding by itself. It is the plan the other areas work from |

## Verifying safely

- Request well-known paths from a short, fixed list. Do not run a wordlist against the application: guessing thousands of paths is a flood, tells the owner little, and the proxy's rate cap will stop it.
- When a file that shouldn't be served is served, read only enough to prove it is the real file. A source-control directory or an environment file is the finding. Its contents are not yours to collect.
- A credential found in a page or a file is recorded by where it was and its first few characters. It is never tried.
- Links to other origins are noted and not followed.

## Recording

- Category `INFO`. Most findings here are `informational` or `low`. A served credential or private key is `high`, and its summary says the credential was not used.
- The script for a disclosure fetches the address and checks for a short, fixed marker that only the real file would contain. It prints the marker's surroundings, not the file.
- One finding per kind of disclosure, listing the addresses, not one per address.

## Stop

Stop and record when a request returns credentials, personal data or source code. Do not use what was found to look further.

## State under coverage

Say which of these were done: the map, the metafiles, the page content, the well-known paths. Say that search-engine and third-party reconnaissance were not possible from the sandbox. If the crawl stopped at its page limit, say that the map is partial.
