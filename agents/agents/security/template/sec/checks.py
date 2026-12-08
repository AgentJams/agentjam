"""The read-only checks: what a website's answers say about its headers, cookies, CORS and TLS.

Every check reads answers to GET requests, and the CORS check adds one request header. None of
them submits a form, signs in, or sends input meant to break anything. What they return are
observations for the assessor to verify, not findings: a finding is recorded with `sec finding add`,
together with the script that demonstrates it.
"""

import json
import re
import urllib.parse
import urllib.request
from datetime import datetime, timezone

import common
import mapper

CHECKS_FILE = "checks.json"
PROBE_ORIGIN = "https://cors-check.invalid"
TLS_URL = "http://sec.proxy/tls"
MIN_HSTS_SECONDS = 15552000
EXPIRY_WARNING_DAYS = 30
MAX_CHECKED_PAGES = 25
SESSION_COOKIE = re.compile(r"sess|sid|auth|token|jwt|login|remember", re.IGNORECASE)
VERSION = re.compile(r"\d+\.\d+")
ERROR_TRACE = re.compile(
    r"Traceback \(most recent call last\)|at [\w.$]+\([\w$]+\.java:\d+\)|Fatal error: .+ on line \d+|"
    r"System\.\w+Exception|ORA-\d{5}|SQLSTATE\[|You have an error in your SQL syntax|at .+ \(.+\.js:\d+:\d+\)"
)


def observation(check, identifier, title, severity, category, url, detail, evidence):
    return {
        "check": check, "id": identifier, "title": title, "severity": severity, "category": category,
        "url": url, "detail": detail, "evidence": evidence,
    }


def first(answer, name):
    values = common.header(answer, name)

    return values[0] if values else None


def directives(policy_header):
    """A Content-Security-Policy's directives, each with its sources."""

    found = {}

    for part in policy_header.split(";"):
        words = part.split()

        if words:
            found[words[0].lower()] = [word.lower() for word in words[1:]]

    return found


def header_observations(answer, secure):
    """What the security headers of one answer leave out or get wrong."""

    url, found = answer["url"], []

    def note(identifier, title, severity, detail, evidence, category="WSTG-CONF"):
        found.append(observation("headers", identifier, title, severity, category, url, detail, evidence))

    hsts = first(answer, "Strict-Transport-Security")
    max_age = re.search(r"max-age=(\d+)", hsts or "")

    if secure and hsts is None:
        note("hsts-missing", "No Strict-Transport-Security header", "low", "Browsers aren't told to use HTTPS for this site alone.", "The header is absent.")
    elif secure and (max_age is None or int(max_age.group(1)) < MIN_HSTS_SECONDS):
        note("hsts-short", "Strict-Transport-Security lasts under six months", "informational", "A short max-age leaves returning visitors unprotected sooner.", hsts)

    csp = first(answer, "Content-Security-Policy")
    rules = directives(csp or "")
    scripts = rules.get("script-src", rules.get("default-src", []))

    if csp is None:
        note("csp-missing", "No Content-Security-Policy header", "low", "Nothing limits where scripts load from if markup is ever injected.", "The header is absent.", "WSTG-CLNT")
    elif {"'unsafe-inline'", "'unsafe-eval'", "*"} & set(scripts):
        note("csp-weak", "Content-Security-Policy allows inline or any-origin scripts", "low", "The policy doesn't stop injected scripts from running.", csp, "WSTG-CLNT")

    if (first(answer, "X-Content-Type-Options") or "").strip().lower() != "nosniff":
        note("nosniff-missing", "No X-Content-Type-Options: nosniff", "informational", "Browsers may guess a response's type instead of trusting the one declared.", "The header is absent or isn't nosniff.")

    if first(answer, "X-Frame-Options") is None and "frame-ancestors" not in rules:
        note("framing-allowed", "The page can be framed by any site", "low", "Neither X-Frame-Options nor a frame-ancestors directive is set, so the page can be overlaid.", "Both are absent.", "WSTG-CLNT")

    if first(answer, "Referrer-Policy") is None:
        note("referrer-policy-missing", "No Referrer-Policy header", "informational", "Full URLs may be sent to other sites as referrers.", "The header is absent.")

    for name in ("Server", "X-Powered-By", "X-AspNet-Version", "X-Generator"):
        value = first(answer, name)

        if value and VERSION.search(value):
            note("version-disclosed", f"{name} names a software version", "informational", "A version makes known weaknesses easier to look up.", f"{name}: {value}", "WSTG-INFO")

    return found


def cookie_attributes(set_cookie):
    name, _, rest = set_cookie.partition("=")
    parts = [part.strip() for part in rest.split(";")[1:]]

    return name.strip(), {part.partition("=")[0].lower(): part.partition("=")[2] for part in parts}


def cookie_observations(answer, secure):
    """What each cookie an answer sets is missing. A cookie's value is never part of an observation."""

    found = []

    for set_cookie in common.header(answer, "Set-Cookie"):
        name, attributes = cookie_attributes(set_cookie)
        shown = f"Set-Cookie: {name}=...; {'; '.join(attributes) or 'no attributes'}"
        session_like = bool(SESSION_COOKIE.search(name))

        def note(identifier, title, severity, detail):
            found.append(observation("cookies", f"{identifier}:{name}", title, severity, "WSTG-SESS", answer["url"], detail, shown))

        if secure and "secure" not in attributes:
            note("cookie-not-secure", f"Cookie {name} has no Secure flag", "medium" if session_like else "low", "The cookie can be sent over plain HTTP.")

        if session_like and "httponly" not in attributes:
            note("cookie-not-httponly", f"Cookie {name} has no HttpOnly flag", "low", "Scripts on the page can read the cookie.")

        if "samesite" not in attributes:
            note("cookie-no-samesite", f"Cookie {name} has no SameSite attribute", "low", "Whether the cookie is sent on cross-site requests is left to each browser's default.")
        elif attributes["samesite"].lower() == "none" and "secure" not in attributes:
            note("cookie-samesite-none-insecure", f"Cookie {name} is SameSite=None without Secure", "low", "Browsers reject or downgrade this combination.")

        if name.startswith("__Host-") and ("secure" not in attributes or "domain" in attributes or attributes.get("path") != "/"):
            note("cookie-host-prefix", f"Cookie {name} breaks the rules of its __Host- prefix", "low", "The prefix requires Secure, Path=/ and no Domain.")

    return found


def cors_observations(policy, url, fetch=common.fetch):
    """Whether the website lets another origin read its answers, asked with one Origin header.

    The origin asked about can never exist, so the answer shows the website's rule without naming anyone's site.
    """

    answer = fetch(policy, "GET", url, headers={"Origin": PROBE_ORIGIN})

    if answer["refused"] or answer["error"]:
        return []

    allowed = first(answer, "Access-Control-Allow-Origin")
    credentials = (first(answer, "Access-Control-Allow-Credentials") or "").lower() == "true"
    evidence = f"Origin: {PROBE_ORIGIN} -> Access-Control-Allow-Origin: {allowed}; Access-Control-Allow-Credentials: {credentials}"

    def note(identifier, title, severity, detail):
        return [observation("cors", identifier, title, severity, "WSTG-CLNT", url, detail, evidence)]

    if allowed == PROBE_ORIGIN and credentials:
        return note("cors-reflects-with-credentials", "CORS trusts any origin with credentials", "high", "Any website can read this answer as the signed-in visitor.")

    if allowed == PROBE_ORIGIN:
        return note("cors-reflects", "CORS trusts any origin", "low", "Any website can read this answer, though without the visitor's cookies.")

    if allowed == "null":
        return note("cors-null", "CORS trusts the null origin", "medium", "Sandboxed pages and local files, which any site can create, can read this answer.")

    if allowed == "*" and credentials:
        return note("cors-wildcard-credentials", "CORS combines a wildcard with credentials", "low", "Browsers refuse this combination, which suggests the rule isn't what was meant.")

    return []


def days_until(when):
    try:
        expires = datetime.strptime(when, "%b %d %H:%M:%S %Y %Z").replace(tzinfo=timezone.utc)
    except (TypeError, ValueError):
        return None

    return (expires - datetime.now(timezone.utc)).days


def tls_observations(facts, origin):
    """What a TLS probe's facts say is wrong with a server's configuration."""

    found = []

    def note(identifier, title, severity, detail, evidence):
        found.append(observation("tls", identifier, title, severity, "WSTG-CRYP", origin, detail, evidence))

    protocols = facts["protocols"]

    for legacy in ("TLSv1.0", "TLSv1.1"):
        if protocols[legacy]["accepted"]:
            note(f"tls-legacy:{legacy}", f"{legacy} is accepted", "medium", "The protocol is deprecated and has known weaknesses.", f"A {legacy} handshake completed with {protocols[legacy].get('cipher')}.")

    if not protocols["TLSv1.2"]["accepted"] and not protocols["TLSv1.3"]["accepted"]:
        note("tls-no-modern", "Neither TLS 1.2 nor TLS 1.3 is accepted", "high", "No current protocol version is available.", json.dumps(protocols))
    elif protocols["TLSv1.3"]["accepted"] is False:
        note("tls-no-1.3", "TLS 1.3 isn't accepted", "informational", "The newest protocol version isn't offered.", protocols["TLSv1.3"].get("error") or "")

    weak = [f"{name}: {result['cipher']} ({result['bits']} bits)" for name, result in protocols.items() if result["accepted"] and result.get("bits", 256) < 128]

    if weak:
        note("tls-weak-cipher", "A cipher under 128 bits is negotiated", "medium", "The cipher is too weak to protect traffic.", "; ".join(weak))

    certificate = facts["certificate"]
    remaining = days_until(certificate.get("notAfter"))

    if not certificate["trusted"]:
        note("tls-certificate-untrusted", "The certificate doesn't verify", "high", "Visitors are warned, or can't tell this server from another.", certificate["error"] or "")
    elif remaining is not None and remaining < EXPIRY_WARNING_DAYS:
        note("tls-certificate-expiring", f"The certificate expires in {remaining} days", "low", "Visitors are warned once it expires.", f"notAfter: {certificate['notAfter']}")

    return found


def tls_facts(policy):
    """Asks the proxy for the origin's TLS configuration, which only the proxy can see."""

    if policy["scheme"] != "https":
        return None

    opener = urllib.request.build_opener()

    try:
        with opener.open(TLS_URL, timeout=120) as answer:
            return json.loads(answer.read())
    except (OSError, ValueError) as error:
        raise common.Problem(f"The proxy couldn't probe the website's TLS configuration: {error}") from error


def content_observations(answer, secure):
    """What a page's own markup gives away, read without running it."""

    url, text, found = answer["url"], common.text_of(answer), []
    page = mapper.read_page(text)

    def note(identifier, title, severity, category, detail, evidence):
        found.append(observation("content", identifier, title, severity, category, url, detail, evidence[:300]))

    for link in page.links:
        target = mapper.absolute(url, link["url"]) or ""
        other_origin = urllib.parse.urlsplit(target).netloc not in ("", urllib.parse.urlsplit(url).netloc)

        if secure and target.startswith("http://"):
            note(f"mixed-content:{target}", "A page served over HTTPS loads a resource over HTTP", "low", "WSTG-CRYP", "The resource can be read or replaced in transit.", target)

        if link["tag"] == "script" and other_origin and not link["integrity"]:
            note(f"sri-missing:{target}", "A script from another origin has no integrity attribute", "informational", "WSTG-CLNT", "The page runs whatever that origin serves.", target)

    for form in page.forms:
        action = mapper.absolute(url, form["action"]) or url
        has_password = any(field["type"] == "password" for field in form["fields"])

        if has_password and (not secure or action.startswith("http://")):
            note(f"password-over-http:{action}", "A password form is sent over plain HTTP", "high", "WSTG-CRYP", "The password can be read in transit.", action)

        if form["method"] == "POST" and not any(re.search(r"csrf|token|authenticity|nonce", field["name"], re.IGNORECASE) for field in form["fields"]):
            note(f"form-without-token:{action}", "A form that changes state carries no anti-forgery token field", "informational", "WSTG-SESS", "Check whether another defence, such as SameSite cookies or a custom header, is in place before reporting this.", action)

    trace = ERROR_TRACE.search(text)

    if trace:
        note("error-trace", "The page shows an internal error trace", "low", "WSTG-ERRH", "Stack traces and database errors reveal how the application is built.", trace.group(0))

    if re.search(r"<title>\s*Index of /", text, re.IGNORECASE):
        note("directory-listing", "The server lists a directory's files", "low", "WSTG-CONF", "Files that aren't linked anywhere can be found by browsing.", "The page's title is an index listing.")

    return found


def html_pages(found):
    pages = [page["url"] for page in found["pages"] if page["status"] == 200 and page["contentType"] in mapper.HTML_TYPES]

    return pages[:MAX_CHECKED_PAGES]


def run(policy, names, url=None, fetch=common.fetch):
    """Runs the named checks over one URL when it is given, and otherwise over the mapped pages."""

    secure = policy["scheme"] == "https"
    mapped = common.read_json(mapper.MAP_FILE, default={"pages": []})
    urls = [url] if url else html_pages(mapped) or [f"{policy['origin']}/"]
    answers = [fetch(policy, "GET", url) for url in urls] if {"headers", "cookies", "content"} & set(names) else []
    answers = [answer for answer in answers if not answer["refused"] and not answer["error"]]
    found = []

    if "headers" in names:
        found += [item for answer in answers for item in header_observations(answer, secure)]

    if "cookies" in names:
        found += [item for answer in answers for item in cookie_observations(answer, secure)]

    if "content" in names:
        found += [item for answer in answers for item in content_observations(answer, secure)]

    if "cors" in names:
        found += [item for url in urls for item in cors_observations(policy, url, fetch)]

    if "tls" in names:
        facts = tls_facts(policy)
        found += tls_observations(facts, policy["origin"]) if facts else []

    return deduplicated(found)


def deduplicated(found):
    """One observation per kind, naming every page it was seen on, so a header missing everywhere is one line."""

    grouped = {}

    for item in found:
        known = grouped.setdefault(item["id"], {**item, "urls": []})

        if item["url"] not in known["urls"]:
            known["urls"].append(item["url"])

    return list(grouped.values())


def summary(found):
    if not found:
        return "The checks observed nothing to verify."

    lines = [f"{len(found)} observations to verify. None is a finding until it is recorded with `sec finding add`."]
    lines += [f"- [{item['severity']}] {item['title']} ({item['category']}, {len(item['urls'])} pages, first {item['urls'][0]})" for item in found]

    return "\n".join(lines)
