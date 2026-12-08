"""The mitmproxy addon every request leaving the sandbox passes through.

It holds no rules of its own. `policy.py` decides each request, and this file carries the decision
out: it answers a refused request itself, holds a request for its turn under the rate cap, and
writes each request's line to the audit trail. It is the only file that imports mitmproxy.
"""

import asyncio
import json
import time

from mitmproxy import ctx, http

import policy as rules
import tlsprobe

DECISION = "sec_decision"
KILLED = "refused by the assessment proxy"
PROBE_HOST = "sec.proxy"
PROBE_PATH = "/tls"


def described(flow):
    """What the policy and the audit trail need of a request: where it is really going, not where it says."""

    request = flow.request

    return {
        "method": request.method,
        "scheme": request.scheme,
        "host": request.host,
        "port": request.port,
        "hostHeader": request.host_header,
        "url": request.url,
    }


def refused(reason):
    return {"action": "refuse", "reason": reason, "wait": 0.0}


def killed_reason(flow):
    """The reason this addon killed a flow's server connection for, or None when something else ended it."""

    error = flow.error.msg if flow.error else ""

    return error.partition(f"{KILLED} (")[2].partition(")")[0] or None


class ScopeGuard:
    def load(self, loader):
        loader.add_option("sec_policy", str, "/etc/sec/policy.json", "The task's policy, as the host wrote it.")
        loader.add_option("sec_audit", str, "/var/log/sec/traffic.jsonl", "The audit trail to append to.")
        loader.add_option("sec_allow_local", bool, False, "Lets a test reach a fixture server on its own machine.")

    def running(self):
        self.policy = rules.load_policy(ctx.options.sec_policy)
        self.limits = rules.new_limits()
        self.sequence = 0
        self.tls = None
        self.audit = open(ctx.options.sec_audit, "a", buffering=1, encoding="utf-8")

    def done(self):
        self.audit.close()

    def record(self, request, decision, outcome=None):
        self.sequence += 1
        self.audit.write(rules.audit_line(self.sequence, time.time(), request, decision, outcome) + "\n")

    def refuse(self, flow, request, reason):
        status, headers, body = rules.refusal(self.policy, reason, request["url"])
        flow.response = http.Response.make(status, body, headers)
        self.record(request, refused(reason))

    def permitted_addresses(self):
        """The address the host pinned the task to, or none when it isn't one a test may reach."""

        return rules.pinned_addresses(self.policy, ctx.options.sec_allow_local)

    def http_connect(self, flow):
        host, port = flow.request.host, flow.request.port

        if not rules.tunnel_in_scope(self.policy, host, port):
            self.refuse(flow, {"method": "CONNECT", "url": f"{host}:{port}"}, "scope")

    async def request(self, flow):
        request = described(flow)

        if (request["host"], flow.request.path) == (PROBE_HOST, PROBE_PATH):
            await self.probe(flow, request)
            return

        decision = rules.decide(self.policy, self.limits, request, time.monotonic())

        if decision["action"] == "refuse":
            self.refuse(flow, request, decision["reason"])
            return

        flow.metadata[DECISION] = decision
        await asyncio.sleep(decision["wait"])

    async def server_connect(self, data):
        """Checks where a connection is really going, and makes it to the address the test is pinned to.

        WARNING: this is the last check before bytes leave, so it repeats the scope check rather than
        trusting the request hook ran. The website's name is never resolved here: the connection goes
        to the address the host resolved when the test started, whatever the name points to now.
        """

        host, port = data.server.address

        if not rules.tunnel_in_scope(self.policy, host, port):
            data.server.error = f"{KILLED} (scope)"
            return

        addresses = self.permitted_addresses()

        if not addresses:
            data.server.error = f"{KILLED} (address)"
            return

        data.server.address = (addresses[0], port)

    def response(self, flow):
        decision = flow.metadata.pop(DECISION, None)

        if decision is None:
            return

        response = flow.response
        size = len(response.raw_content) if response.raw_content is not None else None
        elapsed = round((time.time() - flow.request.timestamp_start) * 1000)

        self.record(described(flow), decision, {"status": response.status_code, "bytes": size, "ms": elapsed})

    def error(self, flow):
        """Audits a request that was let through and got no answer.

        WARNING: mitmproxy answers these itself with a 502, so a connection `server_connect` killed
        reaches the client as that 502, naming this proxy, and is audited as the refusal it was.
        """

        decision = flow.metadata.pop(DECISION, None)

        if decision is None:
            return

        reason = killed_reason(flow)

        if reason is None:
            self.record(described(flow), decision, {"error": flow.error.msg if flow.error else "connection ended"})
        else:
            self.record(described(flow), refused(reason))

    def tcp_start(self, flow):
        host, port = flow.server_conn.address or ("", 0)
        self.record({"method": "TCP", "url": f"{host}:{port}"}, refused("protocol"))
        flow.kill()

    async def probe(self, flow, request):
        """Answers the one request the proxy serves itself: the TLS configuration of the task's origin."""

        policy = self.policy

        if policy["scheme"] != "https":
            flow.response = http.Response.make(404, "The website under test isn't served over TLS.\n", {"X-Sec-Proxy": "tls"})
            return

        if self.tls is None:
            addresses = self.permitted_addresses()

            if not addresses:
                self.refuse(flow, request, "address")
                return

            started = time.time()
            self.tls = await asyncio.to_thread(tlsprobe.probe, policy["host"], policy["port"], addresses[0])
            elapsed = round((time.time() - started) * 1000)
            self.record({"method": "TLS", "url": policy["origin"]}, {"action": "forward", "reason": None, "wait": 0.0}, {"ms": elapsed})

        headers = {"Content-Type": "application/json", "X-Sec-Proxy": "tls"}
        flow.response = http.Response.make(200, json.dumps(self.tls), headers)


addons = [ScopeGuard()]
