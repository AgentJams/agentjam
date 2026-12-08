# Questions to answer before recording

For each kind of finding, the questions whose answers separate a real weakness from a look-alike. If any answer is "I don't know", find out before recording.

## Missing or weak response header

- Is the header missing on a page where it protects something: an HTML page a visitor opens, or a response that carries private data?
- Is the same protection provided another way? A `frame-ancestors` directive in the content security policy makes `X-Frame-Options` unnecessary.
- Is it missing on every page, or only on error pages and redirects? Say which.
- Is the page served by the application under test, or by a third party outside the scope?

## Cookie attribute

- Is the cookie a session or other sensitive cookie? A preference cookie without `HttpOnly` is rarely a finding.
- Does the page's own script need to read the cookie? Then `HttpOnly` can't be set, and the finding is about where the value is kept, if anything.
- Was the cookie set over HTTPS? A `Secure` attribute can't be judged from an HTTP response.

## Reflected input

- Did the marker come back in the raw response, or only in what a browser rendered after its own script ran?
- Exactly where did it land: element text, an attribute value, a script block, a URL? Was it encoded correctly for that place?
- Does the response's content type make a browser treat it as a page at all? A reflection in a JSON answer served as `application/json` isn't one a browser will run.
- Does a content security policy on that page stop inline script? Then the weakness is real but its consequence is smaller. Say so and score it lower.

## Access control

- Did the response contain the other party's data, or only a 200 status?
- Is the object really someone else's? Check that it differs from what the test account sees of its own.
- Is the data meant to be shared? Look for a page in the application that shows the same data to everyone.
- Does the control request, signed out or as the owner, behave differently? If not, the page may simply be public.

## Error message or version disclosure

- Does the message reveal something useful to someone attacking the application: a file path, a query, a stack trace, an internal address, an exact version?
- A generic "something went wrong" with an incident number is correct behaviour.
- Is the version in a header accurate and specific, or a product name with no version?

## Open redirect

- Did the response's `Location` header point at the other origin, or did the page merely contain a link to it?
- The request was not followed: the proxy would have refused it. The `Location` header in the website's own answer is the evidence.
- Does the application show an interstitial warning before redirecting? Then it is a design choice to note, not a finding.

## Cross-site request forgery

- Does the request change state? A missing token on a search form is not a finding.
- Is the session carried by a cookie at all? A request authorized by a header the browser doesn't add on its own isn't forgeable this way.
- Does the session cookie's `SameSite` attribute already stop the browser sending it cross-site for this method?
- Did the request succeed without the token and with a different `Origin` header? Show both.

## Rate limiting and lockout

- Did you stay within a handful of attempts? Showing the absence of a limit needs no more than about ten.
- Is a limit applied somewhere you can't see, such as a delay, a CAPTCHA after the next attempt, or an alert to the account's owner? Say what you observed and what you couldn't.

## TLS

- Is the observation about the origin under test, on its own port?
- Does `sec check tls` report what the server accepted, or what a client offered? Only what the server accepted is a finding.
- Is the certificate you are looking at the sandbox proxy's own? Every client in the sandbox talks TLS to the proxy, so a browser or `curl` there never sees the website's certificate. `sec check tls` reports the handshake the proxy itself made with the server, and is the only reading to trust.
