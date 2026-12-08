"""What the sandbox's proxy decides of every request: whether it is inside the task's scope, whether
its method is permitted, whether it is within the rate cap, and the audit line written for it.

Everything here is plain Python on the standard library, so it runs and is tested without mitmproxy.
`proxy.py` is the only file that imports mitmproxy, and it decides nothing itself.
"""

import ipaddress
import json
from datetime import datetime, timezone
from urllib.parse import urljoin, urlsplit

DEFAULT_PORTS = {"http": 80, "https": 443}

# INVARIANT: a wait shorter than this is no wait, so rounding in the rate cap's arithmetic never holds
# or refuses a request that is exactly on a boundary.
EPSILON = 1e-6

# INVARIANT: these match NON_PUBLIC_IPV4_BLOCKS in src/scope/constants.ts, with the IPv6 ranges E2B's
# egress filter always denies, so the host and the proxy agree on which addresses are never a website.
NON_PUBLIC_BLOCKS = [
    ipaddress.ip_network(block)
    for block in (
        "0.0.0.0/8",
        "10.0.0.0/8",
        "100.64.0.0/10",
        "127.0.0.0/8",
        "169.254.0.0/16",
        "172.16.0.0/12",
        "192.168.0.0/16",
        "168.63.129.16/32",
        "224.0.0.0/4",
        "240.0.0.0/4",
        "::/127",
        "fc00::/7",
        "fe80::/10",
        "ff00::/8",
    )
]

POLICY_FIELDS = (
    "origin", "scheme", "host", "hostKind", "port", "address", "methods", "writeMethods",
    "requestsPerMinute", "requestBurst", "writesPerMinute", "writeBurst", "maxWaitSeconds",
)

REFUSALS = {
    "scope": "is outside the scope of this test, which is {origin} and nothing else",
    "method": "uses a method the rules of engagement don't permit here; the permitted methods are {methods}",
    "rate": "is over the request rate this test is held to; slow down and send it again",
    "address": "is pinned to an address that isn't on the public internet",
    "protocol": "isn't HTTP, and only HTTP requests can be audited",
}


def load_policy(path):
    """Reads the policy the host wrote for the task, refusing one that leaves a field out."""

    with open(path, encoding="utf-8") as file:
        policy = json.load(file)

    missing = [field for field in POLICY_FIELDS if field not in policy]

    if missing:
        raise ValueError(f"The policy at {path} has no {', '.join(missing)}")

    return policy


def normalized_host(host):
    return host.strip("[]").rstrip(".").lower()


def in_scope(policy, scheme, host, port):
    """Whether a destination is the task's origin: the same scheme, host and port, and nothing else."""

    return scheme == policy["scheme"] and normalized_host(host) == policy["host"] and port == policy["port"]


def tunnel_in_scope(policy, host, port):
    """Whether a CONNECT may open, which names a host and a port before any scheme is known."""

    return normalized_host(host) == policy["host"] and port == policy["port"]


def names_scope_host(policy, host_header):
    """Whether a Host header names the task's host, so a request can't ask its server for another website."""

    if not host_header:
        return True

    name, separator, port = host_header.rpartition(":")

    if not separator or not port.isdigit():
        name, port = host_header, ""

    return normalized_host(name) == policy["host"] and port in ("", str(policy["port"]))


def url_in_scope(policy, url):
    """Whether a URL, which may be relative to the task's origin, is on that origin."""

    if any(character.isspace() or character == "\\" for character in url):
        return False

    try:
        target = urlsplit(url)

        if not target.scheme:
            target = urlsplit(urljoin(f"{policy['origin']}/", url))

        port = target.port
    except ValueError:
        return False

    if target.scheme not in DEFAULT_PORTS or target.hostname is None or target.username is not None:
        return False

    return in_scope(policy, target.scheme, target.hostname, port or DEFAULT_PORTS[target.scheme])


def is_public(address):
    """Whether an address is on the public internet, rather than a loopback, private or link-local one."""

    try:
        parsed = ipaddress.ip_address(address)
    except ValueError:
        return False

    mapped = getattr(parsed, "ipv4_mapped", None)
    checked = mapped or parsed

    return not any(checked.version == block.version and checked in block for block in NON_PUBLIC_BLOCKS)


def addresses_permitted(policy, addresses, allow_local=False):
    """Whether the addresses the task's host resolves to may be connected to.

    Every one of them must be public, so a name that resolves into the sandbox or its host's network
    isn't reached, and a scope that is an address must resolve to itself.
    """

    if not addresses:
        return False

    if policy["hostKind"] == "address" and any(address != policy["host"] for address in addresses):
        return False

    return allow_local or all(is_public(address) for address in addresses)


def pinned_addresses(policy, allow_local=False):
    """The one address every connection of the task is made to, or none when it may not be reached.

    INVARIANT: the address is the one the host resolved the website to when the test started. The
    sandbox never resolves the website's name, so a change to its DNS can't move the test.
    """

    addresses = [policy["address"]]

    return addresses if addresses_permitted(policy, addresses, allow_local) else []


def method_permitted(policy, method):
    return method.upper() in policy["methods"]


def is_write(policy, method):
    return method.upper() in policy["writeMethods"]


def new_limits():
    """The rate cap's state: when each of its two meters next has a free slot."""

    return {"requests": 0.0, "writes": 0.0}


def slot(next_free, now, per_minute, burst):
    """Finds a request's slot on one meter, which allows `burst` requests at once and `per_minute` over time.

    Returns how long the request waits for the slot, and when the meter is next free once it is taken.
    """

    interval = 60.0 / per_minute
    wait = next_free - (burst - 1) * interval - now

    return (wait if wait > EPSILON else 0.0), max(next_free, now) + interval


def reserve(policy, limits, method, now):
    """Takes a request's slot under the rate cap, a write's under the lower cap as well.

    Returns how many seconds the request must be held for its slot, or None when that is longer than
    the policy lets a request wait, in which case no slot is taken.
    """

    wait, next_requests = slot(limits["requests"], now, policy["requestsPerMinute"], policy["requestBurst"])
    next_writes = limits["writes"]

    if is_write(policy, method):
        write_wait, next_writes = slot(limits["writes"], now, policy["writesPerMinute"], policy["writeBurst"])
        wait = max(wait, write_wait)

    if wait > policy["maxWaitSeconds"] + EPSILON:
        return None

    limits["requests"], limits["writes"] = next_requests, next_writes

    return wait


def decide(policy, limits, request, now):
    """Decides one request: refused for its destination, its method or its rate, or forwarded after a wait.

    `request` holds the method, and the scheme, host and port it is going to, with the Host header
    it carries. The checks run in that order, so a request outside the scope never takes a slot.
    """

    scheme, host, port = request["scheme"], request["host"], request["port"]

    if not in_scope(policy, scheme, host, port) or not names_scope_host(policy, request.get("hostHeader")):
        return {"action": "refuse", "reason": "scope", "wait": 0.0}

    if not method_permitted(policy, request["method"]):
        return {"action": "refuse", "reason": "method", "wait": 0.0}

    wait = reserve(policy, limits, request["method"], now)

    if wait is None:
        return {"action": "refuse", "reason": "rate", "wait": 0.0}

    return {"action": "forward", "reason": None, "wait": wait}


def refusal(policy, reason, url):
    """What the proxy answers a refused request with: a status, and a body that says the proxy refused it.

    INVARIANT: every refusal carries the X-Sec-Proxy header, so nothing reads one as the website's own answer.
    """

    explanation = REFUSALS[reason].format(origin=policy["origin"], methods=", ".join(policy["methods"]))
    status = 429 if reason == "rate" else 403
    headers = {"Content-Type": "text/plain; charset=utf-8", "X-Sec-Proxy": f"refused; reason={reason}"}

    if reason == "rate":
        headers["Retry-After"] = str(policy["maxWaitSeconds"])

    return status, headers, f"The assessment proxy refused this request, not the website: {url} {explanation}.\n"


def audit_line(sequence, at, request, decision, outcome=None):
    """Writes the one line the audit trail holds for a request, as JSON.

    `outcome` is what came back for a forwarded request: its status, its size in bytes and how long it
    took, or the error that ended it.
    """

    outcome = outcome or {}

    return json.dumps(
        {
            "n": sequence,
            "at": datetime.fromtimestamp(at, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "method": request["method"],
            "url": request["url"],
            "decision": "forwarded" if decision["action"] == "forward" else "refused",
            "reason": decision["reason"],
            "waitedMs": round(decision["wait"] * 1000),
            "status": outcome.get("status"),
            "bytes": outcome.get("bytes"),
            "ms": outcome.get("ms"),
            "error": outcome.get("error"),
        },
        separators=(",", ":"),
    )
