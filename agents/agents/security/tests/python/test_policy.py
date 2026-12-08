import json
import tempfile
import unittest

import support

import policy as rules

AT = 1000.0


def request(method="GET", scheme="https", host="shop.example.com", port=443, host_header=None, path="/"):
    return {
        "method": method,
        "scheme": scheme,
        "host": host,
        "port": port,
        "hostHeader": host_header,
        "url": f"{scheme}://{host}:{port}{path}",
    }


class LoadingThePolicy(unittest.TestCase):
    def test_reads_the_policy_the_host_builds(self):
        loaded = rules.load_policy(support.FIXTURES / "policy.json")

        self.assertEqual(loaded["origin"], "https://shop.example.com")
        self.assertEqual(set(loaded), set(rules.POLICY_FIELDS))

    def test_refuses_a_policy_that_leaves_a_field_out(self):
        partial = support.policy()
        del partial["methods"]

        with tempfile.NamedTemporaryFile("w", suffix=".json") as file:
            json.dump(partial, file)
            file.flush()

            with self.assertRaisesRegex(ValueError, "methods"):
                rules.load_policy(file.name)


class Scope(unittest.TestCase):
    def test_agrees_with_the_host_on_every_shared_url(self):
        vectors = support.fixture("scope-vectors.json")
        policy = support.policy()

        self.assertEqual(policy["origin"], vectors["origin"])

        for vector in vectors["vectors"]:
            with self.subTest(vector["why"], url=vector["url"]):
                self.assertEqual(rules.url_in_scope(policy, vector["url"]), vector["inScope"])

    def test_is_one_scheme_host_and_port(self):
        policy = support.policy()

        self.assertTrue(rules.in_scope(policy, "https", "shop.example.com", 443))
        self.assertTrue(rules.in_scope(policy, "https", "SHOP.example.com.", 443))
        self.assertFalse(rules.in_scope(policy, "http", "shop.example.com", 443))
        self.assertFalse(rules.in_scope(policy, "https", "shop.example.com", 8443))
        self.assertFalse(rules.in_scope(policy, "https", "www.shop.example.com", 443))
        self.assertFalse(rules.in_scope(policy, "https", "example.com", 443))
        self.assertFalse(rules.in_scope(policy, "https", "203.0.113.7", 443))

    def test_opens_a_tunnel_to_the_scope_alone(self):
        policy = support.policy()

        self.assertTrue(rules.tunnel_in_scope(policy, "shop.example.com", 443))
        self.assertFalse(rules.tunnel_in_scope(policy, "shop.example.com", 22))
        self.assertFalse(rules.tunnel_in_scope(policy, "admin.shop.example.com", 443))
        self.assertFalse(rules.tunnel_in_scope(policy, "attacker.test", 443))

    def test_refuses_a_host_header_that_names_another_website(self):
        policy = support.policy()

        self.assertTrue(rules.names_scope_host(policy, None))
        self.assertTrue(rules.names_scope_host(policy, "shop.example.com"))
        self.assertTrue(rules.names_scope_host(policy, "Shop.Example.com:443"))
        self.assertFalse(rules.names_scope_host(policy, "attacker.test"))
        self.assertFalse(rules.names_scope_host(policy, "shop.example.com:8443"))
        self.assertFalse(rules.names_scope_host(policy, "internal.shop.example.com"))


class Addresses(unittest.TestCase):
    def test_knows_which_addresses_are_public(self):
        public = ["203.0.113.7", "8.8.8.8", "2001:db8::1"]
        private = [
            "0.0.0.0", "10.1.2.3", "100.64.0.1", "127.0.0.1", "127.8.8.8", "169.254.169.254", "172.16.0.1",
            "172.31.255.255", "192.168.0.1", "168.63.129.16", "224.0.0.1", "255.255.255.255", "::1", "::",
            "fd00::1", "fe80::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "not an address", "",
        ]

        for address in public:
            with self.subTest(address):
                self.assertTrue(rules.is_public(address))

        for address in private:
            with self.subTest(address):
                self.assertFalse(rules.is_public(address))

    def test_matches_the_blocks_the_host_refuses(self):
        source = (support.AGENT / "src" / "scope" / "constants.ts").read_text(encoding="utf-8")
        listed = source.partition("NON_PUBLIC_IPV4_BLOCKS = [")[2].partition("]")[0]
        host_blocks = {block.strip().strip('"') for block in listed.split(",") if block.strip()}
        proxy_blocks = {str(block) for block in rules.NON_PUBLIC_BLOCKS if block.version == 4}

        self.assertEqual(proxy_blocks, host_blocks)

    def test_connects_only_when_every_address_is_public(self):
        policy = support.policy()

        self.assertTrue(rules.addresses_permitted(policy, ["203.0.113.7"]))
        self.assertTrue(rules.addresses_permitted(policy, ["203.0.113.7", "2001:db8::1"]))
        self.assertFalse(rules.addresses_permitted(policy, []))
        self.assertFalse(rules.addresses_permitted(policy, ["127.0.0.1"]))
        self.assertFalse(rules.addresses_permitted(policy, ["203.0.113.7", "10.0.0.5"]))
        self.assertFalse(rules.addresses_permitted(policy, ["169.254.169.254"]))

    def test_holds_an_address_scope_to_that_address(self):
        policy = support.policy(host="203.0.113.7", hostKind="address")

        self.assertTrue(rules.addresses_permitted(policy, ["203.0.113.7"]))
        self.assertFalse(rules.addresses_permitted(policy, ["203.0.113.8"]))

    def test_gives_the_pinned_address_and_never_another(self):
        self.assertEqual(rules.pinned_addresses(support.policy()), ["203.0.113.20"])
        self.assertEqual(rules.pinned_addresses(support.policy(address="203.0.113.9")), ["203.0.113.9"])

    def test_gives_no_address_when_the_pin_isnt_public(self):
        for address in ("10.0.0.5", "127.0.0.1", "169.254.169.254", "not-an-address", ""):
            self.assertEqual(rules.pinned_addresses(support.policy(address=address)), [], address)

    def test_gives_no_address_when_an_address_scope_is_pinned_elsewhere(self):
        policy = support.policy(host="203.0.113.7", hostKind="address", address="203.0.113.8")

        self.assertEqual(rules.pinned_addresses(policy), [])

    def test_refuses_a_policy_that_pins_no_address(self):
        partial = support.policy()
        del partial["address"]

        with tempfile.NamedTemporaryFile("w", suffix=".json") as file:
            json.dump(partial, file)
            file.flush()

            with self.assertRaisesRegex(ValueError, "address"):
                rules.load_policy(file.name)

    def test_reaches_this_machine_only_when_a_test_asks(self):
        policy = support.local_policy(8000)

        self.assertFalse(rules.addresses_permitted(policy, ["127.0.0.1"]))
        self.assertTrue(rules.addresses_permitted(policy, ["127.0.0.1"], allow_local=True))


class Methods(unittest.TestCase):
    def test_lets_a_test_account_change_itself_and_never_delete(self):
        policy = support.policy()

        for method in ("GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "get", "Post"):
            with self.subTest(method):
                self.assertTrue(rules.method_permitted(policy, method))

        for method in ("DELETE", "TRACE", "CONNECT", "PROPFIND", "MKCOL", "delete", ""):
            with self.subTest(method):
                self.assertFalse(rules.method_permitted(policy, method))

    def test_lets_a_signed_out_task_submit_forms_and_nothing_more(self):
        policy = support.policy(methods=["GET", "HEAD", "OPTIONS", "POST"], writeMethods=["POST"])

        self.assertTrue(rules.method_permitted(policy, "POST"))
        self.assertFalse(rules.method_permitted(policy, "PUT"))
        self.assertFalse(rules.method_permitted(policy, "PATCH"))
        self.assertFalse(rules.method_permitted(policy, "DELETE"))

    def test_knows_which_methods_change_state(self):
        policy = support.policy()

        self.assertFalse(rules.is_write(policy, "GET"))
        self.assertTrue(rules.is_write(policy, "post"))
        self.assertTrue(rules.is_write(policy, "PATCH"))


class RateCap(unittest.TestCase):
    def waits(self, policy, limits, method, count, now=AT):
        return [rules.reserve(policy, limits, method, now) for _ in range(count)]

    def test_lets_a_burst_through_and_then_spaces_requests_out(self):
        policy, limits = support.policy(), rules.new_limits()
        waits = self.waits(policy, limits, "GET", 23)

        self.assertEqual(waits[:20], [0.0] * 20)
        self.assertAlmostEqual(waits[20], 0.2)
        self.assertAlmostEqual(waits[21], 0.4)
        self.assertAlmostEqual(waits[22], 0.6)

    def test_refuses_once_the_wait_is_longer_than_a_request_may_be_held(self):
        policy, limits = support.policy(), rules.new_limits()
        waits = self.waits(policy, limits, "GET", 200)
        held = [wait for wait in waits if wait is not None]

        self.assertEqual(len(held), 20 + 75)
        self.assertAlmostEqual(max(held), policy["maxWaitSeconds"])
        self.assertTrue(all(wait is None for wait in waits[len(held):]))

    def test_never_forwards_more_than_the_cap_over_any_minute(self):
        policy, limits = support.policy(), rules.new_limits()
        sent_at = []

        for tick in range(1200):
            now = AT + tick * 0.05
            wait = rules.reserve(policy, limits, "GET", now)

            if wait is not None:
                sent_at.append(now + wait)

        for start in sent_at:
            within = [at for at in sent_at if start <= at < start + 60]
            self.assertLessEqual(len(within), policy["requestsPerMinute"] + policy["requestBurst"])

    def test_frees_up_as_time_passes(self):
        policy, limits = support.policy(), rules.new_limits()
        self.waits(policy, limits, "GET", 60)

        self.assertGreater(rules.reserve(policy, limits, "GET", AT), 0)
        self.assertEqual(rules.reserve(policy, limits, "GET", AT + 120), 0.0)

    def test_caps_writes_lower_than_reads(self):
        policy, limits = support.policy(), rules.new_limits()
        waits = self.waits(policy, limits, "POST", 12)

        self.assertEqual(waits[:5], [0.0] * 5)
        self.assertAlmostEqual(waits[5], 3.0)
        self.assertAlmostEqual(waits[9], 15.0)
        self.assertEqual(waits[10:], [None, None])
        self.assertEqual(rules.reserve(policy, limits, "GET", AT), 0.0)

    def test_takes_no_slot_for_a_request_it_refuses(self):
        policy, limits = support.policy(), rules.new_limits()
        self.waits(policy, limits, "POST", 10)
        before = dict(limits)

        self.assertIsNone(rules.reserve(policy, limits, "POST", AT))
        self.assertEqual(limits, before)


class Deciding(unittest.TestCase):
    def decide(self, asked, policy=None, limits=None, now=AT):
        return rules.decide(policy or support.policy(), limits if limits is not None else rules.new_limits(), asked, now)

    def test_forwards_a_permitted_request_to_the_scope(self):
        self.assertEqual(self.decide(request()), {"action": "forward", "reason": None, "wait": 0.0})

    def test_refuses_another_host_port_or_scheme(self):
        for outside in (
            request(host="attacker.test"),
            request(host="www.shop.example.com"),
            request(port=8443),
            request(scheme="http", port=80),
            request(scheme="http"),
            request(host="169.254.169.254", scheme="http", port=80),
            request(host_header="attacker.test"),
        ):
            with self.subTest(outside["url"], host_header=outside["hostHeader"]):
                self.assertEqual(self.decide(outside), {"action": "refuse", "reason": "scope", "wait": 0.0})

    def test_refuses_a_method_the_rules_dont_permit(self):
        self.assertEqual(self.decide(request("DELETE"))["reason"], "method")
        self.assertEqual(self.decide(request("TRACE"))["reason"], "method")

    def test_a_read_only_policy_forwards_reads_and_refuses_every_method_that_submits(self):
        policy = support.policy(methods=["GET", "HEAD", "OPTIONS"], writeMethods=[])

        self.assertEqual(self.decide(request("GET"), policy)["action"], "forward")

        for method in ("POST", "PUT", "PATCH", "DELETE"):
            self.assertEqual(self.decide(request(method), policy)["reason"], "method")

    def test_refuses_over_the_rate_cap(self):
        policy, limits = support.policy(), rules.new_limits()
        decisions = [self.decide(request("POST"), policy, limits) for _ in range(11)]

        self.assertEqual([decision["action"] for decision in decisions[:10]], ["forward"] * 10)
        self.assertEqual(decisions[10], {"action": "refuse", "reason": "rate", "wait": 0.0})

    def test_takes_no_slot_for_a_request_outside_the_scope_or_the_rules(self):
        policy, limits = support.policy(), rules.new_limits()

        for _ in range(500):
            self.decide(request(host="attacker.test"), policy, limits)
            self.decide(request("DELETE"), policy, limits)

        self.assertEqual(limits, rules.new_limits())

    def test_checks_the_scope_before_the_method(self):
        self.assertEqual(self.decide(request("DELETE", host="attacker.test"))["reason"], "scope")


class Refusing(unittest.TestCase):
    def test_says_the_proxy_refused_and_why(self):
        policy = support.policy()

        for reason, expected in (("scope", 403), ("method", 403), ("address", 403), ("protocol", 403), ("rate", 429)):
            with self.subTest(reason):
                status, headers, body = rules.refusal(policy, reason, "https://attacker.test/")

                self.assertEqual(status, expected)
                self.assertEqual(headers["X-Sec-Proxy"], f"refused; reason={reason}")
                self.assertIn("The assessment proxy refused this request, not the website", body)

    def test_names_the_scope_and_the_permitted_methods(self):
        policy = support.policy()

        self.assertIn("https://shop.example.com and nothing else", rules.refusal(policy, "scope", "https://attacker.test/")[2])
        self.assertIn("GET, HEAD, OPTIONS, POST, PUT, PATCH", rules.refusal(policy, "method", "https://shop.example.com/")[2])
        self.assertEqual(rules.refusal(policy, "rate", "https://shop.example.com/")[1]["Retry-After"], "15")


class Auditing(unittest.TestCase):
    def test_writes_one_json_line_for_a_forwarded_request(self):
        asked = request("POST", path="/cart?item=4")
        decision = {"action": "forward", "reason": None, "wait": 0.25}
        line = rules.audit_line(7, 1790000000.5, asked, decision, {"status": 302, "bytes": 0, "ms": 41})

        self.assertNotIn("\n", line)
        self.assertEqual(
            json.loads(line),
            {
                "n": 7,
                "at": "2026-09-21T14:13:20.500Z",
                "method": "POST",
                "url": "https://shop.example.com:443/cart?item=4",
                "decision": "forwarded",
                "reason": None,
                "waitedMs": 250,
                "status": 302,
                "bytes": 0,
                "ms": 41,
                "error": None,
            },
        )

    def test_writes_why_a_request_was_refused(self):
        asked = request(host="attacker.test")
        entry = json.loads(rules.audit_line(1, AT, asked, {"action": "refuse", "reason": "scope", "wait": 0.0}))

        self.assertEqual((entry["decision"], entry["reason"], entry["status"]), ("refused", "scope", None))
        self.assertEqual(entry["url"], "https://attacker.test:443/")

    def test_writes_the_error_that_ended_a_request(self):
        decision = {"action": "forward", "reason": None, "wait": 0.0}
        entry = json.loads(rules.audit_line(2, AT, request(), decision, {"error": "connection reset"}))

        self.assertEqual((entry["decision"], entry["error"], entry["status"]), ("forwarded", "connection reset", None))

    def test_holds_no_headers_or_bodies(self):
        asked = {**request(), "hostHeader": "shop.example.com", "headers": {"Cookie": "session=abc"}, "body": "password=hunter2"}
        line = rules.audit_line(3, AT, asked, {"action": "forward", "reason": None, "wait": 0.0}, {"status": 200})

        self.assertNotIn("session=abc", line)
        self.assertNotIn("hunter2", line)


if __name__ == "__main__":
    unittest.main()
