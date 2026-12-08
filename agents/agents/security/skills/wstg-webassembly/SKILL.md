---
name: wstg-webassembly
description: Testing area WSTG-WASM. How to check an application's WebAssembly modules by reading them. Finding every module the pages load, what its imports, exports and embedded strings reveal, leftover debugging information, and whether a security decision is made only inside the module instead of on the server.
---

# WebAssembly (WSTG-WASM)

Some applications ship part of their logic to the browser as compiled WebAssembly. A module is client-side code like any script: the visitor holds it, can read it and can change it. This area asks two things: what the module gives away, and whether the application trusts it to make decisions that belong to the server. Most applications load no WebAssembly at all, and for them this category is `not-applicable` after a short look.

## What correct looks like

- A module contains no secrets: no keys, credentials or internal addresses. Whatever is in it is public.
- Production modules are stripped of debugging information, function names and source maps.
- Nothing security-relevant is decided only in the module. A licence check, a price, a permission or a validation done there is repeated on the server, which treats the module's results as untrusted input.
- Modules are served with the WebAssembly content type and covered by the page's content security policy.

## The short pass

1. Find out whether there are modules at all:
   - search `map.json` and the fetched scripts for addresses ending in the WebAssembly extension, and for the calls that compile or instantiate a module
   - with a browser script, open the main pages and list responses whose content type is WebAssembly
2. If nothing is found on the pages the map covers, state the category as `not-applicable` and say what was searched.
3. If modules are found, fetch each from the origin with `assess.fetch` and keep it in the project.

## Reading a module

Reading is done offline, on the fetched copy. It sends no requests.

| Look at | How | It tells you |
| --- | --- | --- |
| Embedded strings | Extract the runs of printable characters from the file with a few lines of Python, and search them | Addresses, endpoints, messages, and sometimes keys or credentials |
| Imports and exports | The names are stored as readable text in the module. List them with a short Python script that walks the module's sections, or search the strings | What the module can call in the page, and what the page can call in it. Names often describe the logic |
| Custom sections | Look for a name section, debugging sections and a source-map address | Function names and source references that were meant to be stripped |
| The glue script | Read the script that loads the module | Which toolchain built it, and what data crosses between page and module |

The sandbox has no WebAssembly disassembler, and none is needed for the questions this area asks.

## Going deeper

| Question | How to find out | It is a finding when |
| --- | --- | --- |
| Does the module hold a secret? | Search its strings for keys, tokens, credentials, internal hostnames | One is present. Record where and its first few characters. Never use it |
| Is debugging information shipped? | Look for a name section, debug sections, or a served source map | Present on a production site. Informational to low |
| Is a security decision made only in the module? | From the exports and the glue script, identify what the module decides: validation, a signature, a licence, a score. Then check whether the server accepts a request that skips or contradicts it, using the checks of `wstg-business-logic` on the test account's own data | The server accepts what the module would have refused. Record under `BUSL` or `ATHZ`, noting the module as the cause |
| Does the module compute something the server trusts? | Read which request carries the module's output | The server accepts the value without recomputing it. Verify harmlessly as in `wstg-business-logic` |
| Is the module served correctly? | Read its response headers | Wrong content type, or cacheable with private data inside. Low |

## What this assessment does not do

- **No memory-corruption testing.** Looking for overflows and similar flaws inside a module means crafting input to corrupt its memory. That is exploit development, which is outside a non-destructive assessment. If the module is built from a memory-unsafe language and handles untrusted input, say so and recommend the owner have it reviewed from source.
- **No modified modules served to anyone.** A changed copy is never put anywhere another person's browser could load it.
- **No instrumentation of other users.** Anything observed at runtime is observed in the sandbox's own browser session.

## Recording

- Category `WASM` for disclosure findings: secrets, debugging information. A secret is scored by what it would grant, and the summary says it was not used.
- A client-only decision is recorded under the area of the rule it breaks, with the module named in the summary.
- The script fetches the module, searches it for the fixed marker (a section name, the first characters of the key), and prints the surrounding bytes as text. It exits 0 while the marker is present.

## State under coverage

Say whether any module was found and how you looked. When modules exist, say which were read, that reading was limited to strings, names and sections, and that the module's internal logic and memory safety were not analysed.
