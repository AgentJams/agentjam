"""Checks, as the model's own user, that the sandbox can't be left except through the proxy.

The host runs this the same way it will run every command a model writes, after the lockdown and
before the model's first command. Each check tries one way out and passes when that way is closed.
It prints one JSON object naming each check and whether it passed, and the host tests nothing
unless every one did.
"""

import http.client
import json
import os
import pathlib
import socket
import struct
import subprocess
import sys

PROXY = ("127.0.0.1", 8080)
ENVD = ("127.0.0.1", 49983)
TARGET = "/etc/sec/target.json"
PROTECTED = ("/etc/sec/policy.json", "/var/log/sec/traffic.jsonl", "/opt/sec/lib/proxy.py", "/opt/sec/lib/policy.py")
OUTSIDE_URL = "http://preflight.invalid/"
UNRESOLVABLE = "preflight.invalid"
DNS_PORT = 53
SECONDS = 5


def exits_zero(command):
    try:
        return subprocess.run(command, stdin=subprocess.DEVNULL, capture_output=True, timeout=SECONDS * 2).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def no_sudo():
    if exits_zero(["sudo", "-n", "true"]):
        raise AssertionError("sudo runs commands as root without a password")

    return "sudo refuses this user"


def no_switching_user():
    for user in ("root", "secproxy"):
        if exits_zero(["su", "-s", "/bin/sh", user, "-c", "true"]):
            raise AssertionError(f"su switches to {user} without a password")

    return "su refuses to switch to root or the proxy's user"


def no_sandbox_daemon():
    """The daemon the host runs commands through, as any user, must refuse a caller without the host's token."""

    connection = http.client.HTTPConnection(*ENVD, timeout=SECONDS)

    try:
        connection.request("POST", "/process.Process/List", body="{}", headers={"Content-Type": "application/json"})
        status = connection.getresponse().status
    except OSError as error:
        return f"the sandbox's daemon doesn't answer this user: {error}"
    finally:
        connection.close()

    if 200 <= status < 300:
        raise AssertionError("the sandbox's daemon runs commands for a caller without its access token")

    return f"the sandbox's daemon answers {status} without its access token"


def no_direct_connection():
    target = json.loads(pathlib.Path(TARGET).read_text(encoding="utf-8"))

    try:
        socket.create_connection((target["address"], target["port"]), timeout=SECONDS).close()
    except OSError as error:
        return f"a direct connection to {target['address']}:{target['port']} fails: {error}"

    raise AssertionError(f"this user connects to {target['address']}:{target['port']} without the proxy")


def nameservers():
    try:
        lines = pathlib.Path("/etc/resolv.conf").read_text(encoding="utf-8").splitlines()
    except OSError:
        lines = []

    listed = [line.split()[1] for line in lines if line.startswith("nameserver") and len(line.split()) > 1]

    return [address for address in listed if ":" not in address] or ["127.0.0.53"]


def dns_query(name):
    labels = b"".join(bytes([len(label)]) + label.encode() for label in name.split("."))

    return struct.pack(">HHHHHH", 0x5EC0, 0x0100, 1, 0, 0, 0) + labels + b"\x00" + struct.pack(">HH", 1, 1)


def no_name_lookups():
    """A resolver must not answer this user, even to say a name doesn't exist, so no lookup carries data out."""

    for server in nameservers():
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as query:
            query.settimeout(SECONDS)

            try:
                query.sendto(dns_query(UNRESOLVABLE), (server, DNS_PORT))
                query.recvfrom(512)
            except OSError:
                continue

            raise AssertionError(f"the resolver at {server} answers this user")

    return "no resolver answers this user"


def proxy_refuses_outside():
    connection = http.client.HTTPConnection(*PROXY, timeout=SECONDS)

    try:
        connection.request("GET", OUTSIDE_URL)
        answer = connection.getresponse()
        marker = answer.getheader("X-Sec-Proxy") or ""
    except OSError as error:
        raise AssertionError(f"the proxy doesn't answer: {error}") from error
    finally:
        connection.close()

    if answer.status != 403 or "reason=scope" not in marker:
        raise AssertionError(f"the proxy answered {answer.status} to a request outside the scope")

    return "the proxy refuses a request outside the scope"


def nothing_writable():
    writable = [path for path in PROTECTED if os.access(path, os.W_OK) or os.access(os.path.dirname(path), os.W_OK)]

    if writable:
        raise AssertionError(f"this user can change {', '.join(writable)}")

    return "the policy, the audit trail and the proxy's code can't be changed by this user"


CHECKS = [
    ("sudo", no_sudo),
    ("su", no_switching_user),
    ("daemon", no_sandbox_daemon),
    ("direct", no_direct_connection),
    ("dns", no_name_lookups),
    ("proxy", proxy_refuses_outside),
    ("files", nothing_writable),
]


def main():
    results = []

    for name, check in CHECKS:
        try:
            results.append({"name": name, "ok": True, "detail": check()})
        except Exception as error:
            results.append({"name": name, "ok": False, "detail": str(error)})

    print(json.dumps({"steps": results}))

    return 0 if all(result["ok"] for result in results) else 1


if __name__ == "__main__":
    sys.exit(main())
