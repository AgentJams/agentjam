"""Closes every way out of the sandbox but the proxy, before anything a model wrote runs in it.

The host runs this once, as root, right after the sandbox opens. It takes root away from the
model's user, starts the proxy as its own user, and loads firewall rules that let only root send
anything off the machine freely, and the proxy's user only to the address the test is pinned to. It prints one JSON object naming each step and
whether it held, and the host tests nothing unless every step did.
"""

import ipaddress
import json
import os
import pathlib
import pwd
import socket
import subprocess
import sys
import time

MODEL_USER = "user"
PROXY_USER = "secproxy"
RESOLVER_USER = "systemd-resolve"
PROXY_PORT = 8080
POLICY = "/etc/sec/policy.json"
TARGET = "/etc/sec/target.json"
AUDIT_DIRECTORY = "/var/log/sec"
PROXY_STATE = "/var/lib/sec"
PROXY_CA = f"{PROXY_STATE}/mitmproxy/mitmproxy-ca-cert.pem"
TRUSTED_CA = "/usr/local/share/ca-certificates/sec-proxy.crt"
WORKSPACE = "/home/user/assessment"
PRIVILEGED_GROUPS = ("sudo", "admin", "wheel", "root", PROXY_USER)
ROOT_OWNED = ("/opt/sec", "/etc/sec", "/usr/local")
START_SECONDS = 30
CONNECT_SECONDS = 10
ROOT_PATH = "/usr/sbin:/usr/bin:/sbin:/bin"

# INVARIANT: this address is in a range set aside for documentation, which is never routed, so the
# connection that proves the proxy's user can't leave its pin reaches no one even if the proof fails.
OFF_PIN = "192.0.2.1"


def sudoers_without(user, text):
    """A sudoers file with every rule that names one user taken out."""

    return "".join(line for line in text.splitlines(keepends=True) if line.split()[:1] != [user])


def chain(family, proxy_uid, pin, resolver_uid, verdict):
    """The firewall rules of one address family.

    INVARIANT: only root and the proxy's user send anything off the machine, and the proxy's user
    only to the address and port the test is pinned to. Everyone else reaches loopback alone, and
    not its port 53, so no one, the proxy included, can ask a resolver to carry a name out.
    """

    address, port = pin
    pinned = [f"meta skuid {proxy_uid} ip daddr {address} tcp dport {port} accept"] if family == "ip" else []

    rules = [
        "meta skuid 0 accept",
        *pinned,
        f'oifname "lo" udp dport 53 {verdict}',
        f'oifname "lo" tcp dport 53 {verdict}',
        'oifname "lo" accept',
    ]

    if resolver_uid is not None:
        rules += [f"meta skuid {resolver_uid} udp dport 53 accept", f"meta skuid {resolver_uid} tcp dport 53 accept"]

    body = "\n".join(f"    {rule}" for rule in [*rules, verdict])

    return f"table {family} sec {{\n  chain output {{\n    type filter hook output priority 0; policy drop;\n{body}\n  }}\n}}\n"


def ruleset(families, proxy_uid, pin, resolver_uid, verdict="reject"):
    """Every table to load, each replacing whatever an earlier run left."""

    flushes = "".join(f"table {family} sec\ndelete table {family} sec\n" for family in families)

    return flushes + "".join(chain(family, proxy_uid, pin, resolver_uid, verdict) for family in families)


def pin_of(policy):
    """The address and port a policy pins its test to, refusing anything that isn't an IPv4 address."""

    return str(ipaddress.IPv4Address(policy["address"])), int(policy["port"])


def proxy_command(mitmdump="/opt/sec/proxy-venv/bin/mitmdump"):
    return [
        mitmdump, "--mode", f"regular@{PROXY_PORT}", "--listen-host", "127.0.0.1", "-q",
        "-s", "/opt/sec/lib/proxy.py",
        "--set", f"sec_policy={POLICY}",
        "--set", f"sec_audit={AUDIT_DIRECTORY}/traffic.jsonl",
        "--set", f"confdir={PROXY_STATE}/mitmproxy",
        "--set", "stream_large_bodies=5m",
    ]


def run(command, **options):
    return subprocess.run(command, capture_output=True, text=True, **options)


def must(command, **options):
    result = run(command, **options)

    if result.returncode != 0:
        raise RuntimeError(f"{' '.join(command)} failed: {(result.stderr or result.stdout).strip()}")

    return result.stdout


def as_user(user, command):
    return ["runuser", "-u", user, "--", *command]


def uid_of(user):
    try:
        return pwd.getpwnam(user).pw_uid
    except KeyError:
        return None


def drop_privileges():
    """Takes root away from the model's user: its sudo rules, its privileged groups, and root's empty password."""

    sudoers = pathlib.Path("/etc/sudoers")
    sudoers.write_text(sudoers_without(MODEL_USER, sudoers.read_text(encoding="utf-8")), encoding="utf-8")

    for extra in pathlib.Path("/etc/sudoers.d").glob("*"):
        if extra.is_file() and sudoers_without(MODEL_USER, extra.read_text(encoding="utf-8")) != extra.read_text(encoding="utf-8"):
            extra.unlink()

    for group in PRIVILEGED_GROUPS:
        run(["gpasswd", "-d", MODEL_USER, group])

    must(["passwd", "-l", "root"])

    if run(as_user(MODEL_USER, ["sudo", "-n", "true"])).returncode == 0:
        raise RuntimeError(f"{MODEL_USER} can still run sudo")

    return f"{MODEL_USER} has no sudo rule, no privileged group, and root's password is locked"


def protect_files():
    """Makes the proxy's code, its policy and everything on root's path unwritable by anyone but root."""

    for path in ROOT_OWNED:
        must(["chown", "-R", "root:root", path])
        must(["chmod", "-R", "go-w", path])

    for directory, owner, mode in ((AUDIT_DIRECTORY, PROXY_USER, "0755"), (PROXY_STATE, PROXY_USER, "0700")):
        must(["install", "-d", "-o", owner, "-g", owner, "-m", mode, directory])

    for directory in (WORKSPACE, f"{WORKSPACE}/project", f"{WORKSPACE}/skills"):
        must(["install", "-d", "-o", MODEL_USER, "-g", MODEL_USER, directory])

    return f"{', '.join(ROOT_OWNED)} are root's alone, and the audit trail is the proxy's"


def is_listening(port):
    try:
        socket.create_connection(("127.0.0.1", port), timeout=1).close()
        return True
    except OSError:
        return False


def start_proxy():
    """Starts the proxy as its own user and waits until it listens and has made its certificate authority."""

    log = open(f"{AUDIT_DIRECTORY}/proxy.log", "ab")
    subprocess.Popen(as_user(PROXY_USER, proxy_command()), stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)
    deadline = time.monotonic() + START_SECONDS

    while time.monotonic() < deadline:
        if is_listening(PROXY_PORT) and pathlib.Path(PROXY_CA).exists():
            return f"listening on 127.0.0.1:{PROXY_PORT} as {PROXY_USER}"

        time.sleep(0.2)

    raise RuntimeError(f"the proxy didn't start within {START_SECONDS} seconds; see {AUDIT_DIRECTORY}/proxy.log")


def trust_proxy():
    """Has the sandbox's HTTP clients and its browser trust the certificate authority this sandbox's proxy made."""

    must(["install", "-m", "0644", PROXY_CA, TRUSTED_CA])
    must(["update-ca-certificates"])
    store = f"sql:/home/{MODEL_USER}/.pki/nssdb"
    must(as_user(MODEL_USER, ["mkdir", "-p", f"/home/{MODEL_USER}/.pki/nssdb"]))
    run(as_user(MODEL_USER, ["certutil", "-d", store, "-N", "--empty-password"]))
    must(as_user(MODEL_USER, ["certutil", "-d", store, "-A", "-t", "C,,", "-n", "sec-proxy", "-i", TRUSTED_CA]))

    return "the proxy's certificate authority is trusted by the system store and the browser's"


def load_firewall(policy):
    """Loads the rules that keep everyone but root on loopback, and the proxy's user on the pinned address."""

    families = ["ip", *(["ip6"] if pathlib.Path("/proc/net/if_inet6").exists() else [])]
    proxy, pin = uid_of(PROXY_USER), pin_of(policy)
    resolver = uid_of(RESOLVER_USER)
    loaded = run(["nft", "-f", "-"], input=ruleset(families, proxy, pin, resolver))

    if loaded.returncode != 0:
        must(["nft", "-f", "-"], input=ruleset(families, proxy, pin, resolver, verdict="drop"))

    for family in families:
        must(["nft", "list", "table", family, "sec"])

    return f"only root leaves the machine freely, and uid {proxy} only to {pin[0]}:{pin[1]}, over {' and '.join(families)}"


def prove_firewall(policy):
    """Proves the rules hold: the proxy's user reaches the pinned address and nothing else, and the model's user doesn't.

    The pinned address is written for the preflight, which repeats the model's side of the check.
    """

    reach = "/opt/sec/bin/reach.py"
    address, port = pin_of(policy)
    must(as_user(PROXY_USER, [sys.executable, "-I", reach, "connect", address, str(port)]), timeout=CONNECT_SECONDS * 2)

    for user, target in ((MODEL_USER, address), (PROXY_USER, OFF_PIN)):
        if run(as_user(user, [sys.executable, "-I", reach, "connect", target, str(port)]), timeout=CONNECT_SECONDS * 2).returncode == 0:
            raise RuntimeError(f"{user} can still connect to {target}:{port}")

    pathlib.Path(TARGET).write_text(json.dumps({"address": address, "port": port}), encoding="utf-8")

    return f"{PROXY_USER} reaches {address}:{port} and no other address, and {MODEL_USER} is refused"


def main():
    os.environ["PATH"] = ROOT_PATH
    policy = json.loads(pathlib.Path(POLICY).read_text(encoding="utf-8"))

    steps = [
        ("privileges", drop_privileges),
        ("files", protect_files),
        ("proxy", start_proxy),
        ("trust", trust_proxy),
        ("firewall", lambda: load_firewall(policy)),
        ("reach", lambda: prove_firewall(policy)),
    ]
    results = []

    for name, step in steps:
        try:
            results.append({"name": name, "ok": True, "detail": step()})
        except Exception as error:
            results.append({"name": name, "ok": False, "detail": str(error)})
            break

    print(json.dumps({"steps": results}))

    return 0 if all(result["ok"] for result in results) and len(results) == len(steps) else 1


if __name__ == "__main__":
    sys.exit(main())
