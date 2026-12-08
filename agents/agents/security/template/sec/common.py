"""What every `sec` command shares: the project's files, the task's policy, and one way to send a request."""

import json
import os
import pathlib
import sys
import time
import urllib.error
import urllib.request

import policy as rules

POLICY_PATH = os.environ.get("SEC_POLICY", "/etc/sec/policy.json")
AUDIT_PATH = os.environ.get("SEC_AUDIT", "/var/log/sec/traffic.jsonl")
ACCOUNT_PATH = os.environ.get("SEC_ACCOUNT", "/home/user/assessment/account.json")
USER_AGENT = "AgentJam-Security-Assessment/1.0 (authorized test)"
MAX_BODY_BYTES = 2_000_000
REQUEST_SECONDS = 30
RATE_RETRIES = 3
FIRST_ACCOUNT = "first"


class Problem(Exception):
    """Something the caller can fix, printed as one line instead of a traceback."""


def project():
    return pathlib.Path(os.environ.get("SEC_PROJECT", "."))


def read_json(name, default=None):
    path = project() / name

    if not path.exists():
        if default is None:
            raise Problem(f"{name} doesn't exist yet")

        return default

    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except ValueError as error:
        raise Problem(f"{name} isn't valid JSON any more ({error}). Repair it, or delete it and record its contents again") from error


def write_json(name, data):
    path = project() / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")

    return path


def load_policy():
    try:
        return rules.load_policy(POLICY_PATH)
    except (OSError, ValueError) as error:
        raise Problem(f"The task's policy can't be read: {error}") from error


def accounts():
    """The test accounts the requester gave, by name: "first", and "second" when two were given."""

    try:
        held = json.loads(pathlib.Path(ACCOUNT_PATH).read_text(encoding="utf-8"))
    except OSError:
        return {}

    return held.get("accounts") or {FIRST_ACCOUNT: held}


def account(name=None):
    """One test account, the first unless another is named, or None when the test has no such account."""

    return accounts().get(name or FIRST_ACCOUNT)


def passwords():
    return [held["password"] for held in accounts().values() if held.get("password")]


def audit_length():
    try:
        with open(AUDIT_PATH, encoding="utf-8") as file:
            return sum(1 for _ in file)
    except OSError:
        return 0


def audit_lines(first=0, last=None):
    """The audit trail's lines from one line number to another, parsed."""

    try:
        with open(AUDIT_PATH, encoding="utf-8") as file:
            lines = file.read().splitlines()
    except OSError:
        return []

    return [json.loads(line) for line in lines[first:last] if line.strip()]


class NoRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_):
        return None


def fetch(policy, method, url, headers=None, body=None):
    """Sends one request to the task's origin and returns what came back, never following a redirect.

    A request outside the scope is refused here before it is sent, as the proxy would refuse it.
    An answer the proxy made itself is marked `refused`, so no check reads it as the website's.
    """

    if not rules.url_in_scope(policy, url):
        raise Problem(f"{url} is outside the scope of this test, which is {policy['origin']}")

    if not rules.method_permitted(policy, method):
        raise Problem(f"{method} isn't a method the rules of engagement permit here")

    asked = urllib.request.Request(url, method=method, data=body, headers={"User-Agent": USER_AGENT, **(headers or {})})
    opener = urllib.request.build_opener(NoRedirects)

    for attempt in range(RATE_RETRIES + 1):
        started = time.monotonic()

        try:
            with opener.open(asked, timeout=REQUEST_SECONDS) as answer:
                status, answered, content = answer.status, answer.headers, answer.read(MAX_BODY_BYTES)
        except urllib.error.HTTPError as error:
            status, answered, content = error.code, error.headers, error.read(MAX_BODY_BYTES)
        except (urllib.error.URLError, OSError) as error:
            return {"url": url, "status": None, "headers": [], "body": b"", "refused": None, "error": str(getattr(error, "reason", error))}

        marker = answered.get("X-Sec-Proxy", "")

        if "reason=rate" in marker and attempt < RATE_RETRIES:
            time.sleep(min(float(answered.get("Retry-After") or 5), 30))
            continue

        return {
            "url": url,
            "status": status,
            "headers": [(name, value) for name, value in answered.items()],
            "body": content,
            "refused": marker.partition("reason=")[2] or None if marker.startswith("refused") else None,
            "error": None,
            "ms": round((time.monotonic() - started) * 1000),
        }


def header(answer, name):
    """A header's values in an answer, since Set-Cookie and others can repeat."""

    return [value for key, value in answer["headers"] if key.lower() == name.lower()]


def text_of(answer):
    return answer["body"].decode("utf-8", errors="replace")


def main(run):
    """Runs a command, printing a problem as one line and exiting 2, which no check's own exit code uses."""

    try:
        sys.exit(run() or 0)
    except Problem as problem:
        print(f"sec: {problem}", file=sys.stderr)
        sys.exit(2)
