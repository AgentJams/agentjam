"""Runs the real mitmproxy addon between a client and two websites, all three on 127.0.0.1.

Skipped where mitmproxy isn't installed. Nothing here leaves this machine: a request to another
host is refused by the proxy before any name is looked up or any connection opened.
"""

import http.client
import importlib.util
import json
import os
import pathlib
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request

import support

import preflight
from test_cli import FRAMING_SCRIPT, Cli, Shop, finding_arguments

HAS_MITMPROXY = importlib.util.find_spec("mitmproxy") is not None

PAGES = {
    "/": (200, [("Content-Type", "text/html")], "<h1>Shop</h1>"),
    "/account": (200, [("Content-Type", "text/html"), ("Set-Cookie", "session=abc123")], "private"),
}


class Proxy:
    """One mitmdump process running the addon for a policy, with the audit trail it writes."""

    def __init__(self, policy, allow_local=True):
        self.directory = tempfile.TemporaryDirectory()
        folder = pathlib.Path(self.directory.name)
        self.audit = folder / "traffic.jsonl"
        self.port = support.free_port()
        (folder / "policy.json").write_text(json.dumps(policy), encoding="utf-8")

        self.process = subprocess.Popen(
            [
                sys.executable, "-c", "from mitmproxy.tools.main import mitmdump; mitmdump()",
                "--mode", f"regular@{self.port}", "--listen-host", "127.0.0.1", "-q",
                "-s", str(support.SEC / "proxy.py"),
                "--set", f"sec_policy={folder / 'policy.json'}",
                "--set", f"sec_audit={self.audit}",
                "--set", f"sec_allow_local={'true' if allow_local else 'false'}",
                "--set", f"confdir={folder / 'conf'}",
            ],
            env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"},
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
        )
        self.wait_until_listening()

    def wait_until_listening(self):
        for _ in range(200):
            if self.process.poll() is not None:
                raise RuntimeError(f"mitmdump exited: {self.process.stdout.read().decode()}")

            try:
                socket.create_connection(("127.0.0.1", self.port), timeout=0.2).close()
                return
            except OSError:
                time.sleep(0.1)

        raise RuntimeError("mitmdump never started listening")

    def send(self, method, url, headers=None, body=None):
        """Sends one request through the proxy, returning its status, headers and body."""

        opener = urllib.request.build_opener(urllib.request.ProxyHandler({"http": f"http://127.0.0.1:{self.port}"}))
        asked = urllib.request.Request(url, method=method, headers=headers or {}, data=body)

        try:
            with opener.open(asked, timeout=30) as answer:
                return answer.status, dict(answer.headers), answer.read().decode()
        except urllib.error.HTTPError as error:
            return error.code, dict(error.headers), error.read().decode()

    def lines(self):
        if not self.audit.exists():
            return []

        return [json.loads(line) for line in self.audit.read_text(encoding="utf-8").splitlines()]

    def close(self):
        self.process.terminate()
        self.process.wait(timeout=20)
        self.process.stdout.close()
        self.directory.cleanup()


@unittest.skipUnless(HAS_MITMPROXY, "mitmproxy isn't installed")
class TheProxy(unittest.TestCase):
    def setUp(self):
        self.target = support.Website(PAGES)
        self.other = support.Website(PAGES)
        self.proxy = Proxy(support.local_policy(self.target.port))
        self.addCleanup(self.target.close)
        self.addCleanup(self.other.close)
        self.addCleanup(lambda: self.proxy.close())

    def test_forwards_a_request_to_the_scope_and_audits_it(self):
        status, headers, body = self.proxy.send("GET", f"{self.target.origin}/account?tab=orders")

        self.assertEqual((status, body), (200, "private"))
        self.assertNotIn("X-Sec-Proxy", headers)
        self.assertEqual(len(self.target.seen("GET")), 1)

        [line] = self.proxy.lines()

        self.assertEqual(line["n"], 1)
        self.assertEqual(line["method"], "GET")
        self.assertEqual(line["url"], f"{self.target.origin}/account?tab=orders")
        self.assertEqual((line["decision"], line["reason"], line["status"], line["bytes"]), ("forwarded", None, 200, 7))
        self.assertNotIn("abc123", json.dumps(line))

    def test_passes_the_preflights_check_that_it_refuses_what_is_outside_the_scope(self):
        saved = preflight.PROXY
        preflight.PROXY = ("127.0.0.1", self.proxy.port)
        self.addCleanup(lambda: setattr(preflight, "PROXY", saved))

        self.assertIn("refuses a request outside the scope", preflight.proxy_refuses_outside())
        self.assertEqual(self.target.requests, [])

    def test_refuses_another_port_of_the_same_host(self):
        status, headers, body = self.proxy.send("GET", f"{self.other.origin}/")

        self.assertEqual(status, 403)
        self.assertEqual(headers["X-Sec-Proxy"], "refused; reason=scope")
        self.assertIn("not the website", body)
        self.assertEqual(self.other.requests, [])
        self.assertEqual([(line["decision"], line["reason"]) for line in self.proxy.lines()], [("refused", "scope")])

    def test_refuses_another_host_without_looking_it_up(self):
        for url in ("http://attacker.test/", f"http://www.127.0.0.1:{self.target.port}/", "http://169.254.169.254/latest/meta-data/"):
            with self.subTest(url):
                status, headers, _ = self.proxy.send("GET", url)

                self.assertEqual(status, 403)
                self.assertEqual(headers["X-Sec-Proxy"], "refused; reason=scope")

        self.assertEqual(self.target.requests, [])
        self.assertEqual([line["reason"] for line in self.proxy.lines()], ["scope"] * 3)

    def test_refuses_a_host_header_that_names_another_website(self):
        status, headers, _ = self.proxy.send("GET", f"{self.target.origin}/", headers={"Host": "attacker.test"})

        self.assertEqual((status, headers["X-Sec-Proxy"]), (403, "refused; reason=scope"))
        self.assertEqual(self.target.requests, [])

    def test_refuses_a_tunnel_to_another_host(self):
        connection = http.client.HTTPSConnection("127.0.0.1", self.proxy.port, timeout=30)
        connection.set_tunnel("attacker.test", 443)

        with self.assertRaisesRegex(OSError, "403"):
            connection.connect()

        connection.close()

        [line] = self.proxy.lines()

        self.assertEqual((line["method"], line["url"], line["decision"], line["reason"]), ("CONNECT", "attacker.test:443", "refused", "scope"))

    def test_refuses_a_method_the_rules_dont_permit(self):
        status, headers, body = self.proxy.send("DELETE", f"{self.target.origin}/account")

        self.assertEqual((status, headers["X-Sec-Proxy"]), (403, "refused; reason=method"))
        self.assertIn("GET, HEAD, OPTIONS, POST, PUT, PATCH", body)
        self.assertEqual(self.target.requests, [])
        self.assertEqual([(line["method"], line["reason"]) for line in self.proxy.lines()], [("DELETE", "method")])

    def test_forwards_a_permitted_write_with_its_body(self):
        status, _, _ = self.proxy.send("POST", f"{self.target.origin}/account", body=b"name=Tester")

        self.assertEqual(status, 200)
        self.assertEqual([request["body"] for request in self.target.seen("POST")], [b"name=Tester"])
        self.assertNotIn("Tester", self.proxy.audit.read_text(encoding="utf-8"))

    def test_writes_one_line_for_every_request(self):
        self.proxy.send("GET", f"{self.target.origin}/")
        self.proxy.send("GET", f"{self.other.origin}/")
        self.proxy.send("DELETE", f"{self.target.origin}/")
        self.proxy.send("GET", f"{self.target.origin}/missing")

        lines = self.proxy.lines()

        self.assertEqual([line["n"] for line in lines], [1, 2, 3, 4])
        self.assertEqual([line["decision"] for line in lines], ["forwarded", "refused", "refused", "forwarded"])
        self.assertEqual([line["status"] for line in lines], [200, None, None, 404])


@unittest.skipUnless(HAS_MITMPROXY, "mitmproxy isn't installed")
class TheProxyUnderARateCap(unittest.TestCase):
    def test_holds_requests_for_their_turn_and_refuses_the_rest(self):
        target = support.Website(PAGES)
        policy = support.local_policy(target.port, requestsPerMinute=60, requestBurst=2, maxWaitSeconds=1)
        proxy = Proxy(policy)
        self.addCleanup(target.close)
        self.addCleanup(proxy.close)

        started = time.monotonic()
        answers = [proxy.send("GET", f"{target.origin}/") for _ in range(3)]
        elapsed = time.monotonic() - started

        self.assertEqual([status for status, _, _ in answers], [200, 200, 200])
        self.assertGreaterEqual(elapsed, 0.9)
        self.assertGreater(proxy.lines()[2]["waitedMs"], 500)

        policy = support.local_policy(target.port, requestsPerMinute=6, requestBurst=2, maxWaitSeconds=1)
        strict = Proxy(policy)
        self.addCleanup(strict.close)
        seen_before = len(target.requests)
        answers = [strict.send("GET", f"{target.origin}/") for _ in range(4)]

        self.assertEqual([status for status, _, _ in answers], [200, 200, 429, 429])
        self.assertEqual(answers[2][1]["X-Sec-Proxy"], "refused; reason=rate")
        self.assertEqual(len(target.requests) - seen_before, 2)
        self.assertEqual([line["reason"] for line in strict.lines()], [None, None, "rate", "rate"])


@unittest.skipUnless(HAS_MITMPROXY, "mitmproxy isn't installed")
class TheProxyWithoutLeaveToReachThisMachine(unittest.TestCase):
    def test_never_connects_to_an_address_that_isnt_public(self):
        target = support.Website(PAGES)
        proxy = Proxy(support.local_policy(target.port), allow_local=False)
        self.addCleanup(target.close)
        self.addCleanup(proxy.close)

        status, _, body = proxy.send("GET", f"{target.origin}/")

        self.assertEqual(status, 502)
        self.assertIn("refused by the assessment proxy (address)", body)
        self.assertEqual(target.requests, [])
        self.assertEqual([(line["decision"], line["reason"]) for line in proxy.lines()], [("refused", "address")])


@unittest.skipUnless(HAS_MITMPROXY, "mitmproxy isn't installed")
class TheProxyPinnedToAnAddress(unittest.TestCase):
    def test_connects_to_the_pinned_address_without_resolving_the_name(self):
        target = support.Website(PAGES)
        scope = {"origin": f"http://shop.invalid:{target.port}", "host": "shop.invalid", "hostKind": "name"}
        proxy = Proxy(support.local_policy(target.port, **scope))
        self.addCleanup(target.close)
        self.addCleanup(proxy.close)

        status, _, body = proxy.send("GET", f"http://shop.invalid:{target.port}/account")

        self.assertEqual((status, body), (200, "private"))
        self.assertEqual(len(target.seen("GET")), 1)
        self.assertEqual([line["decision"] for line in proxy.lines()], ["forwarded"])

    def test_never_follows_the_name_to_another_address(self):
        target = support.Website(PAGES)
        scope = {"origin": f"http://localhost:{target.port}", "host": "localhost", "hostKind": "name", "address": "127.0.0.2"}
        proxy = Proxy(support.local_policy(target.port, **scope))
        self.addCleanup(target.close)
        self.addCleanup(proxy.close)

        status, _, _ = proxy.send("GET", f"http://localhost:{target.port}/account")

        self.assertEqual(status, 502)
        self.assertEqual(target.requests, [])


@unittest.skipUnless(HAS_MITMPROXY, "mitmproxy isn't installed")
class TheCliThroughTheProxy(unittest.TestCase):
    """The real `sec` commands, sending every request through the real addon to a website on 127.0.0.1."""

    def setUp(self):
        self.shop = Shop()
        self.proxy = Proxy(support.local_policy(self.shop.port))
        self.cli = Cli(self, self.shop)
        self.cli.env.update(HTTP_PROXY=f"http://127.0.0.1:{self.proxy.port}", http_proxy=f"http://127.0.0.1:{self.proxy.port}", SEC_AUDIT=str(self.proxy.audit))
        self.cli.write("framing.py", FRAMING_SCRIPT)
        self.addCleanup(self.shop.close)
        self.addCleanup(self.proxy.close)

    def test_audits_every_request_a_map_sends(self):
        code, output = self.cli.run("map")
        lines = self.proxy.lines()

        self.assertEqual(code, 0, output)
        self.assertEqual(len(lines), len(self.shop.requests))
        self.assertEqual({line["decision"] for line in lines}, {"forwarded"})
        self.assertEqual({line["method"] for line in lines}, {"GET"})

    def test_ties_a_finding_to_the_requests_its_script_made(self):
        self.cli.run("map")
        code, output = self.cli.run(*finding_arguments(self.cli, self.shop.origin))
        [finding] = self.cli.read("findings.json")["findings"]
        _, shown = self.cli.run("finding", "evidence", "F-001")
        _, traffic = self.cli.run("traffic", "--finding", "F-001")

        self.assertEqual(code, 0, output)
        self.assertEqual(finding["lastRepro"]["auditTo"] - finding["lastRepro"]["auditFrom"], 1)
        self.assertEqual([(line["method"], line["url"], line["status"]) for line in json.loads(shown)["requests"]], [("GET", f"{self.shop.origin}/", 200)])
        self.assertEqual(len(traffic.strip().splitlines()), 1)

    def test_shows_a_script_the_proxys_refusal_and_audits_it(self):
        self.cli.write(
            "outside.py",
            "import sys, urllib.request, urllib.error\n"
            "try:\n    urllib.request.urlopen('http://attacker.test/')\n"
            "except urllib.error.HTTPError as error:\n    print(error.code, error.headers['X-Sec-Proxy'])\n    sys.exit(0)\n"
            "sys.exit(1)\n",
        )
        code, output = self.cli.run(*finding_arguments(self.cli, self.shop.origin, repro="outside.py"))
        _, refused = self.cli.run("traffic", "--refused")

        self.assertEqual(code, 0, output)
        self.assertIn("403 refused; reason=scope", self.cli.read("findings.json")["findings"][0]["lastRepro"]["output"])
        self.assertIn("attacker.test", refused)
        self.assertEqual(self.shop.requests, [])


if __name__ == "__main__":
    unittest.main()
