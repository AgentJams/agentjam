---
name: wstg-weak-cryptography
description: Testing area WSTG-CRYP. How to judge the application's use of cryptography from outside. The TLS versions and cipher the server accepts, its certificate, whether anything sensitive travels unencrypted, mixed content, and signs of weak or home-made cryptography in tokens the application issues.
---

# Weak cryptography (WSTG-CRYP)

From outside, cryptography shows in two places: the channel the application is served over, and the values it hands the browser that are meant to be unguessable or unreadable. This area checks both by observation. It involves no attempt to break anything.

## What correct looks like

- The server accepts TLS 1.3 and, where older clients need it, TLS 1.2. It refuses TLS 1.0 and 1.1 and every SSL version.
- The cipher suites it accepts provide forward secrecy and authenticated encryption. Null, anonymous, export-grade and other long-broken suites are off.
- Its certificate is valid for the host, unexpired, issued by an authority browsers trust, and uses a key and signature of current strength.
- Nothing is served over plain HTTP except a redirect to HTTPS, and browsers are told never to fall back to it.
- Pages served over HTTPS load every resource over HTTPS.
- Sensitive values never travel in addresses, where they end up in logs, history and referrer headers.
- Tokens the application issues come from a cryptographically secure random generator, or are signed with a current algorithm and a key the client never sees.

## The short pass

1. `sec check tls` handshakes with the origin and writes to `checks.json` which protocol versions the server accepted, the cipher it chose, and whether its certificate verified, for which names, and until when. The proxy makes these handshakes itself, since everything else in the sandbox sees the proxy's certificate rather than the website's.
2. `sec check headers content` reports whether strict transport security is sent, and any resource a page loads over HTTP.
3. Search the mapped addresses and forms for sensitive values in query strings: tokens, passwords, personal data.

For an origin served over plain HTTP, that fact is the finding, and the rest of this area doesn't apply.

## Going deeper

| Question | How to find out | It is a finding when |
| --- | --- | --- |
| Are old protocol versions accepted? | `sec check tls` | TLS 1.0 or 1.1 is accepted |
| Is the certificate sound? | The same check's certificate reading | It is expired or about to be, doesn't cover the host, or doesn't verify |
| Is anything sensitive sent in an address? | Read `map.json` and the scripts for what they put in query strings | A session token, a password or a recovery token travels in an address |
| Is there mixed content? | `sec check content`, and the pages' source | A script or stylesheet is loaded over HTTP by an HTTPS page. An image is a lesser case |
| Do tokens look random? | Collect a few tokens the application issues to the test account (session, recovery link as shown in a page, anti-forgery) and compare them by eye | They are short, sequential, share most of their characters, or decode to readable data such as an id or a time |
| Is a signed token signed well? | Decode the header of a signed token and read the algorithm it names | It names no algorithm, or one long considered weak. Do not modify and resubmit tokens |
| Is anything "encrypted" that is only encoded? | Decode values that look like base64 or hex in cookies, hidden fields and addresses | The decoded value is readable data the client could change, such as a price or a role |

## Verifying safely

- Everything here is read from handshakes and responses. Nothing needs a state-changing request.
- Do not try to forge, alter or predict a token to prove it is weak. Describe what its structure shows and recommend an opaque, server-generated value.
- Do not test padding or timing behaviour of encrypted values. Those tests need thousands of crafted requests, which the rules of engagement rule out. Say that it was not tested.
- Never send the HTTP version of an HTTPS origin a request. It is a different origin, and the proxy will refuse it. Its handling is read from the strict transport security header.
- Tokens are described in findings, never quoted.

## Reading the TLS check

- The versions listed are those the server **accepted** when offered each one alone. That is what matters. What a client offers is irrelevant.
- An accepted old version is a finding even when a modern one is preferred, since a client can be made to use the old one.
- "Certificate doesn't verify" needs its reason read: expired, wrong name, unknown issuer and self-signed are different problems with different fixes.
- The cipher reported is the one chosen in a modern handshake. The check doesn't enumerate every suite the server would accept, so say that a full cipher inventory was not taken.

## Recording

- Category `CRYP`. Old protocol versions are `low` to `medium`. A certificate that doesn't verify is `medium` to `high`. A token in an address is `medium`. Mixed script content is `medium`.
- Transport findings are shown by `sec check tls` itself, since no script in the sandbox can handshake with the website directly. Write a script that runs `sec check tls`, reads `checks.json`, and exits 0 while the observation is still listed.
- The fix names the versions to turn off, or the attribute or header to add, and where a public configuration guide would help the owner, says so.

## State under coverage

Say that protocol versions and the certificate were read, that a full cipher inventory, key-exchange parameters and padding behaviour were not, and whether token structure was looked at.
