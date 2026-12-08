---
name: wstg-injection
description: Testing area WSTG-INJT. How to find out whether user input is ever treated as code or markup, without causing damage. Harmless markers that show how input is encoded on output, signs that input reached a database, template, command or file path, server-side redirects and requests, and where to stop once it is shown.
---

# Input validation and injection (WSTG-INJT)

Injection is what happens when something a user typed is handled as part of a program: a page's markup, a database query, a template, a command, a path, an address to fetch. This area asks whether any input crosses that line. The test is always the same shape: send input that is harmless but would be handled differently if it were treated as code, and read how it comes back. It ends when the line is shown to be crossable. It never goes on to cross it.

## What correct looks like

- Output is encoded for the exact place it lands: HTML text, an attribute, script, a URL, a stylesheet. Each has its own encoding.
- Queries to databases and other interpreters are parameterized, so input can't change their structure.
- Input is validated on the server against what is allowed for that field: type, length, range, format.
- The application never builds a command, a file path or a template from input. Where it must refer to a file or a destination, it maps an identifier to a value from a list it holds.
- Redirects go only to destinations on an allowlist. Requests the server makes on a user's behalf go only to destinations the application chose.
- Objects are bound from requests field by field, so a client can't set fields the form didn't offer.

## The short pass

1. From `map.json`, list every input: query parameters, form fields, path segments that vary, JSON properties, and headers the application reads.
2. For each input that is reflected into a page, send a unique harmless marker and read the raw response at the place it lands. `references/markers.md` describes the marker and how to read each place.
3. For each input that looks like it reaches a lookup (an id, a search term, a sort order, a filter), send a value that is syntactically meaningful to common interpreters but harmless, and compare the response with that of an ordinary value.
4. For each parameter that holds an address or a path (`next`, `return`, `url`, `file`), read how the application answers a destination outside the origin: the `Location` header of its answer is the evidence. The redirect is never followed.

Limit the pass to the inputs that matter for the instructions. A complete pass over every parameter of a large application doesn't fit one assessment. Say which were covered.

## Going deeper

| Question | How to find out | It is a finding when |
| --- | --- | --- |
| Is reflected input encoded? | The marker, read in the raw response | The marker's special characters come back unencoded in a place where a browser would treat them as markup or script |
| Is stored input encoded where it is shown? | Only on the test account's own data, in a field only that account sees: store the marker, then read the page that shows it | As above. Never store a marker where another user would see it, and remove it afterwards |
| Does input reach a query? | Compare an ordinary value, the same value with one stray quote character, and the same with the quote doubled | The stray quote produces an error or a different result and the doubled one behaves like the ordinary value. That difference is the finding. Stop there |
| Does input reach a template? | Send a short arithmetic expression in the syntax of common template languages as the value, and read whether its text or its result comes back | The result comes back. Stop there |
| Does input reach a command or a file path? | Do not test by trying to run or read anything. Look for the signs: an error message naming a shell, a file path or a system call, when the value contains a character that is special to them | The error shows the input reached a command or path. Record under this area with the error as evidence |
| Can the server be made to redirect anywhere? | The address parameter, with a destination on a domain reserved for examples | The `Location` header of the application's own answer names that destination |
| Can the server be made to fetch an address? | Where a feature fetches an address the user supplies, read the application's stated limits and how it answers an address on a reserved example domain. The sandbox can't observe an outbound fetch | The answer shows the fetch was attempted. Never supply an internal address, a loopback address or a cloud metadata address |
| Does the server bind fields the form didn't offer? | On the test account's own profile update, add one harmless property that the read endpoint returns but the form doesn't send, such as a display flag | The property changes. Never try a field that grants a role or privilege on any object but the test account's, and say what was and wasn't tried |
| Does the `Host` header end up in pages? | Not tested: the proxy forwards requests only to the origin's own host | Note under coverage |

## Verifying safely

- The marker proves the weakness. Nothing more is sent once it has. Do not build anything that would run in a visitor's browser, read a database, run a command or read a file. The owner needs to know the door is open, not what is behind it.
- Nothing in this area needs a request that deletes or alters data, except the two that touch the test account's own profile.
- Query and template checks are made on read-only requests. Never on a form that creates, updates or deletes.
- If a harmless probe causes a 500, do not repeat it in a loop. One repeat confirms it. Record it and move on.
- Scanners' active injection tests are not part of `sec check scan`, which reads responses only. Do not run others.

## Recording

- Category `INJT`. Reflected unencoded markup is `medium`, since it needs a victim to follow a link. Stored is higher when other users would see it, which this test never demonstrates, so say so. Evidence that input reaches a query, template or command is `high` or above, and the summary says exploitation was not attempted.
- The script sends the ordinary value and the marker, and prints a short excerpt around where each landed. For a query, it prints the status and length of each of the three answers.
- The fix names the control (encode for the context, parameterize the query, map an identifier to an allowlist) and the input it applies to.

## Stop

Stop as soon as the difference is shown. Stop if a probe returns data the request shouldn't have reached, or changes or breaks anything.

## State under coverage

Say which inputs were tested, with which of the checks, and which were left. Say that exploitation wasn't attempted, that stored input was tested only in the test account's private fields, and that request smuggling, response splitting and `Host` header handling can't be tested through the sandbox's proxy.
