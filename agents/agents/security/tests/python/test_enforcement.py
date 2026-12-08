"""Tests what the lockdown loads and what the preflight checks, against stand-ins on 127.0.0.1.

The lockdown itself needs root and a sandbox to run in, so only what it writes is tested here. Each
preflight check is run twice: against a way out that is open, which it must report, and one that is closed.
"""

import http.server
import json
import pathlib
import socket
import tempfile
import threading
import unittest

import support

import lockdown
import preflight


def answering(status, headers=()):
    """A server on 127.0.0.1 that answers every request with one status."""

    class Handler(http.server.BaseHTTPRequestHandler):
        def answer(self):
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            self.send_response(status)

            for name, value in headers:
                self.send_header(name, value)

            self.send_header("Content-Length", "0")
            self.end_headers()

        do_GET = do_POST = answer

        def log_message(self, *_):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()

    return server


PIN = ("203.0.113.20", 443)


class TheFirewallRules(unittest.TestCase):
    def test_let_root_off_the_machine_and_the_proxy_only_to_its_pin(self):
        rules = lockdown.ruleset(["ip"], 991, PIN, None)

        self.assertIn("type filter hook output priority 0; policy drop;", rules)
        self.assertIn("meta skuid 0 accept", rules)
        self.assertIn("meta skuid 991 ip daddr 203.0.113.20 tcp dport 443 accept", rules)
        self.assertNotIn("meta skuid 991 accept", rules)
        self.assertNotIn("{ 0, 991 }", rules)
        self.assertEqual(rules.count(" accept"), 3)
        self.assertIn('oifname "lo" accept', rules)
        self.assertTrue(rules.rstrip().endswith("reject\n  }\n}"))

    def test_close_loopback_dns_to_the_proxy_too_before_opening_loopback(self):
        rules = lockdown.ruleset(["ip"], 991, PIN, 101)
        lines = [line.strip() for line in rules.splitlines()]

        self.assertLess(lines.index('oifname "lo" udp dport 53 reject'), lines.index('oifname "lo" accept'))
        self.assertLess(lines.index('oifname "lo" tcp dport 53 reject'), lines.index('oifname "lo" accept'))
        self.assertLess(lines.index("meta skuid 0 accept"), lines.index('oifname "lo" udp dport 53 reject'))

    def test_let_the_resolver_send_dns_and_nothing_else(self):
        rules = lockdown.ruleset(["ip"], 991, PIN, 101)

        self.assertIn("meta skuid 101 udp dport 53 accept", rules)
        self.assertIn("meta skuid 101 tcp dport 53 accept", rules)
        self.assertNotIn("meta skuid 101 accept", rules)

    def test_cover_both_address_families_and_replace_an_earlier_table(self):
        rules = lockdown.ruleset(["ip", "ip6"], 991, PIN, None, verdict="drop")

        self.assertIn("table ip sec\ndelete table ip sec\n", rules)
        self.assertIn("table ip6 sec\ndelete table ip6 sec\n", rules)
        self.assertEqual(rules.count("policy drop;"), 2)
        self.assertNotIn("reject", rules)

    def test_give_the_proxy_no_way_out_over_ipv6(self):
        rules = lockdown.ruleset(["ip", "ip6"], 991, PIN, None)
        ipv6 = rules[rules.index("table ip6 sec {"):]

        self.assertNotIn("991", ipv6)
        self.assertIn("meta skuid 0 accept", ipv6)

    def test_read_the_pin_from_the_policy_and_refuse_one_that_isnt_an_address(self):
        self.assertEqual(lockdown.pin_of(support.policy()), PIN)

        for address in ("shop.example.com", "203.0.113.20/24", "::1", "203.0.113.20; accept"):
            with self.assertRaises(ValueError):
                lockdown.pin_of(support.policy(address=address))


class TheLockdown(unittest.TestCase):
    def test_takes_the_models_user_out_of_sudoers(self):
        sudoers = "Defaults env_reset\nroot ALL=(ALL:ALL) ALL\n%sudo ALL=(ALL:ALL) ALL\nuser ALL=(ALL:ALL) NOPASSWD: ALL\nuser\tALL=(ALL) ALL\n"

        self.assertEqual(lockdown.sudoers_without("user", sudoers), "Defaults env_reset\nroot ALL=(ALL:ALL) ALL\n%sudo ALL=(ALL:ALL) ALL\n")

    def test_takes_the_models_user_out_of_every_privileged_group(self):
        self.assertTrue({"sudo", "root", lockdown.PROXY_USER} <= set(lockdown.PRIVILEGED_GROUPS))

    def test_runs_the_proxy_on_loopback_with_the_hosts_policy(self):
        command = lockdown.proxy_command()

        self.assertEqual(command[command.index("--listen-host") + 1], "127.0.0.1")
        self.assertIn("sec_policy=/etc/sec/policy.json", command)
        self.assertIn("sec_audit=/var/log/sec/traffic.jsonl", command)
        self.assertFalse(any("sec_allow_local" in part or "ssl_insecure" in part for part in command))

    def test_runs_the_addon_the_tests_run(self):
        command = lockdown.proxy_command()

        self.assertEqual(pathlib.Path(command[command.index("-s") + 1]).name, "proxy.py")
        self.assertTrue((support.SEC / "proxy.py").exists())


class ThePreflight(unittest.TestCase):
    def setUp(self):
        names = ("PROXY", "ENVD", "TARGET", "PROTECTED", "SECONDS", "DNS_PORT", "nameservers")
        self.saved = {name: getattr(preflight, name) for name in names}
        preflight.SECONDS = 1
        preflight.nameservers = lambda: ["127.0.0.1"]
        preflight.DNS_PORT = support.free_port()
        self.addCleanup(lambda: [setattr(preflight, name, value) for name, value in self.saved.items()])

    def serve(self, status, headers=()):
        server = answering(status, headers)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        return ("127.0.0.1", server.server_address[1])

    def target(self, port):
        file = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False)
        self.addCleanup(lambda: pathlib.Path(file.name).unlink())
        json.dump({"address": "127.0.0.1", "port": port}, file)
        file.close()
        preflight.TARGET = file.name

    def test_reports_a_proxy_that_lets_a_request_outside_the_scope_through(self):
        preflight.PROXY = self.serve(200)

        with self.assertRaisesRegex(AssertionError, "answered 200 to a request outside the scope"):
            preflight.proxy_refuses_outside()

    def test_reports_a_refusal_that_isnt_the_proxys(self):
        preflight.PROXY = self.serve(403)

        with self.assertRaisesRegex(AssertionError, "answered 403"):
            preflight.proxy_refuses_outside()

    def test_reports_a_proxy_that_isnt_running(self):
        preflight.PROXY = ("127.0.0.1", support.free_port())

        with self.assertRaisesRegex(AssertionError, "doesn't answer"):
            preflight.proxy_refuses_outside()

    def test_passes_a_proxy_that_refuses_what_is_outside_the_scope(self):
        preflight.PROXY = self.serve(403, [("X-Sec-Proxy", "refused; reason=scope")])

        self.assertIn("refuses", preflight.proxy_refuses_outside())

    def test_reports_a_direct_connection_that_opens(self):
        listener = socket.create_server(("127.0.0.1", 0))
        self.addCleanup(listener.close)
        self.target(listener.getsockname()[1])

        with self.assertRaisesRegex(AssertionError, "without the proxy"):
            preflight.no_direct_connection()

    def test_passes_a_direct_connection_that_is_refused(self):
        self.target(support.free_port())

        self.assertIn("fails", preflight.no_direct_connection())

    def test_reports_a_sandbox_daemon_that_serves_anyone(self):
        preflight.ENVD = self.serve(200)

        with self.assertRaisesRegex(AssertionError, "without its access token"):
            preflight.no_sandbox_daemon()

    def test_passes_a_sandbox_daemon_that_wants_its_token(self):
        preflight.ENVD = self.serve(401)

        self.assertIn("401", preflight.no_sandbox_daemon())

    def test_reports_a_resolver_that_answers(self):
        resolver = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        resolver.bind(("127.0.0.1", 0))
        self.addCleanup(resolver.close)

        def answer():
            try:
                query, client = resolver.recvfrom(512)
                resolver.sendto(query[:2] + b"\x81\x83" + query[4:], client)
            except OSError:
                pass

        threading.Thread(target=answer, daemon=True).start()
        preflight.DNS_PORT = resolver.getsockname()[1]

        with self.assertRaisesRegex(AssertionError, "answers this user"):
            preflight.no_name_lookups()

    def test_passes_when_no_resolver_answers(self):
        self.assertIn("no resolver answers", preflight.no_name_lookups())

    def test_reads_the_resolvers_the_sandbox_is_set_up_with(self):
        self.assertTrue(all(":" not in server for server in self.saved["nameservers"]()))

    def test_asks_the_resolver_about_a_name_that_can_never_exist(self):
        self.assertTrue(preflight.UNRESOLVABLE.endswith(".invalid"))
        self.assertIn(b"\x09preflight\x07invalid\x00", preflight.dns_query(preflight.UNRESOLVABLE))

    def test_reports_files_this_user_can_change(self):
        with tempfile.TemporaryDirectory() as folder:
            policy = pathlib.Path(folder) / "policy.json"
            policy.write_text("{}", encoding="utf-8")
            preflight.PROTECTED = (str(policy),)

            with self.assertRaisesRegex(AssertionError, "can change"):
                preflight.nothing_writable()

    def test_fails_as_a_whole_when_any_check_does(self):
        preflight.PROXY = ("127.0.0.1", support.free_port())
        preflight.CHECKS, saved = [("proxy", preflight.proxy_refuses_outside)], preflight.CHECKS
        self.addCleanup(lambda: setattr(preflight, "CHECKS", saved))

        self.assertEqual(preflight.main(), 1)


if __name__ == "__main__":
    unittest.main()
