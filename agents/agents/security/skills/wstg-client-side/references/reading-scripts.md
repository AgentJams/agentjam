# Reading a page's scripts

Client-side weaknesses are found by following data: from somewhere a visitor or another site can set it (a source), to somewhere it is turned into markup, code or a navigation (a sink). Reading the scripts for sources and sinks is quicker and safer than probing every parameter in a browser.

## Getting the scripts

`map.json` lists the scripts the pages load among its endpoints, with `script` as their source. Fetch those on the origin under test with `assess.fetch` and keep them in the project to search. Scripts from other origins are out of scope: note them and read no further.

Bundled scripts are long. Search them, don't read them top to bottom. A source map beside a script, if the server serves one, makes it readable, and its being served is itself worth a note under `wstg-information-gathering`.

## Sources: where a visitor's input enters

- the address: its query string, its fragment, its path
- the referring page's address
- a message received from another window
- browser storage and cookies, when something else could have written them
- the name of the window
- the body of a response the visitor influences, such as a search result or a profile field

## Sinks: where input becomes something else

| Kind | What to search for | The concern |
| --- | --- | --- |
| Markup | Assignments to properties that parse a string as HTML, and functions that write to the document | Input becomes elements and script |
| Code | Functions that evaluate a string as script, and timers given a string instead of a function | Input runs |
| Navigation | Assignments to the window's location, and calls that open or replace it | Input chooses where the browser goes |
| Resource addresses | Setting the source of a script, frame or stylesheet from a variable | Input chooses what the page loads |
| Requests | Building a request's address or path from a variable | Input redirects the application's own call, with the user's credentials |
| Storage | Writing input into storage that a later sink reads | The same weakness, delayed |
| Templates | A client-side template rendered with input as part of the template itself | Input is evaluated as an expression |

The safe counterparts set text content, set an attribute through the framework's own binding, or pass input as data to a template.

## Following one path

1. Find a sink.
2. Trace its argument backwards. Does any part of it come from a source, directly or through a variable, a function argument, or storage?
3. Look for what happens between: encoding, an allowlist check, a type conversion. A check that only looks for a few "bad" strings is not a control.
4. If the path looks open, confirm it in the sandbox's browser with a harmless marker in the source, reading the resulting document for whether the marker became structure.
5. If it can't be confirmed, it is a lead for `summary.md`, not a finding.

Frameworks escape by default, so most sinks in a modern application are safe. The ones worth time are where the code steps around the framework: the explicitly "raw" or "unsafe" binding, direct document manipulation, hand-built markup strings.

## Other things worth a search

- **Secrets**: keys, tokens and passwords in scripts. A key meant for a client-side service (maps, analytics) is public by design. One for a server-side service, or one that grants write access, is a finding. Record its first few characters and where it was, and never use it.
- **Endpoints**: every path the scripts call, to compare with `map.json`. Paths that no page links to are entry points for the other areas.
- **Checks made only here**: a role test, a price calculation or a validation that appears only in script is a lead for `wstg-authorization` or `wstg-business-logic`, to verify against the server.
- **Message handlers**: listeners for window messages. Read whether each checks the sender's origin against a fixed value before acting.
- **Comments and debug code**: notes, disabled features, test accounts.
