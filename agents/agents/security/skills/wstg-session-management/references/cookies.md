# Reading a Set-Cookie header

A response can send several `Set-Cookie` headers, one per cookie. `assess.header(answer, "Set-Cookie")` returns them all. Each is the cookie's name and value followed by attributes separated by semicolons. `sec check cookies` reports the attributes of every cookie the mapped pages set.

## Which cookies matter

Judge the cookies that carry identity or state the user shouldn't be able to forge: the session cookie, a "remember me" cookie, an anti-forgery cookie. A cookie that remembers a language or a dismissed banner needs none of what follows.

To tell which is the session cookie, sign in and see which cookie's removal signs you out.

## Attributes

| Attribute | What it does | Expected on a session cookie | Finding when |
| --- | --- | --- | --- |
| `Secure` | The browser sends the cookie only over HTTPS | Always, on an HTTPS origin | Absent. The cookie can be sent in clear if any request goes over HTTP |
| `HttpOnly` | Script in the page can't read the cookie | Always | Absent. Any script that runs in the page can take the session |
| `SameSite` | Whether the cookie is sent on requests started by another site | `Lax` or `Strict` | `None`, or absent on an application that changes state by GET |
| `Path` | Limits the cookie to part of the site | `/` | Rarely a finding. It is not a security boundary |
| `Domain` | Widens the cookie to subdomains | Absent, so the cookie stays on the exact host | Set to a parent domain, so every subdomain receives the session |
| `Expires` / `Max-Age` | How long the browser keeps the cookie | Absent (ends with the browser) or short | A session cookie that lives for months on a sensitive application |

## Name prefixes

A browser enforces two prefixes when a cookie's name starts with them:

- `__Host-`: the cookie must be `Secure`, have no `Domain`, and have `Path=/`. Another subdomain can't set or overwrite it.
- `__Secure-`: the cookie must be `Secure`.

Their absence is informational: worth a line in the fix of another cookie finding, not a finding of its own.

## SameSite in practice

- `Strict`: never sent on a request another site started, including following a link. Strongest, and sometimes inconvenient.
- `Lax`: sent when another site's link is followed with a safe method, not on cross-site form posts or background requests. A sound default.
- `None`: always sent. It requires `Secure`, and leaves forgery protection entirely to tokens.
- Absent: browsers differ. Most treat it as `Lax`, some with exceptions. Don't rely on the default when judging the application, and don't report its absence as more than `low` when anti-forgery tokens are in place.

`SameSite` is a second layer. An application that relies on it alone, with no token on state-changing requests, is depending on every visitor's browser behaving the same way.

## What a cookie's value can tell you

Look, don't alter.

- Length and character set: a short or purely numeric value is suspect.
- Structure: three dot-separated parts of base64 is a signed token whose first two parts can be decoded and read.
- Readable content: a username, a role or a timestamp inside a cookie is something the client could try to change. Whether the server would accept a changed value is not tested by forging one. Report what the value exposes and recommend it be opaque.

## Reporting a cookie finding

Name the cookie, the response that set it and the attributes it had. Never include its value. The fix gives the full header the server should send, for example a session cookie named with the `__Host-` prefix carrying `Secure; HttpOnly; SameSite=Lax; Path=/`.
