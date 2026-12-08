"""Runs the real `sec` commands against a website on 127.0.0.1, in a project made for each test."""

import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

import support

import checks
import scanner

PASSWORD = "correct-horse-battery"

HOME = """<html><head><title>Shop</title>
<script src="https://cdn.other.test/lib.js"></script><script src="/static/app.js"></script></head><body>
<a href="/products">Products</a> <a href="/about#team">About</a> <a href="/logout">Sign out</a>
<a href="https://partner.other.test/offers">Partner</a> <a href="mailto:shop@example.com">Mail</a>
<form action="/search" method="post"><input name="q"><button name="go">Go</button></form>
<form action="/login" method="post"><input name="user"><input name="pass" type="password"><input name="csrf_token" type="hidden"></form>
</body></html>"""

PRODUCTS = """<html><head><title>Products</title></head><body>
<a href="/products?id=1">One</a> <a href="/products?id=2&sort=asc">Two</a> <a href="/products/1/delete">Delete</a>
</body></html>"""

BROKEN = "<html><body><pre>Traceback (most recent call last):\n  File \"app.py\", line 3</pre></body></html>"

HTML = [("Content-Type", "text/html; charset=utf-8")]

ZAP_REPORT = {
    "site": [{
        "@name": "http://127.0.0.1",
        "alerts": [{
            "pluginid": "10038", "name": "Content Security Policy (CSP) Header Not Set", "riskcode": "2", "cweid": "693", "count": "2",
            "instances": [{"uri": "http://127.0.0.1/", "method": "GET", "evidence": ""}, {"uri": "http://127.0.0.1/about", "method": "GET", "evidence": ""}],
        }],
    }],
}


def reflecting_cors(method, path, headers):
    origin = headers.get("Origin", "")

    return 200, [("Content-Type", "application/json"), ("Access-Control-Allow-Origin", origin), ("Access-Control-Allow-Credentials", "true")], "{}"


class Shop(support.Website):
    """A small shop with the weaknesses the checks look for, and one switch that fixes its framing header."""

    def __init__(self):
        self.framing_fixed = False
        super().__init__({
            "/": lambda *_: (200, [*HTML, ("Server", "nginx/1.18.0"), ("Set-Cookie", "session=abc123; Path=/"), *self.framing()], HOME),
            "/products": (200, HTML, PRODUCTS),
            "/about": (200, HTML, "<html><head><title>About</title></head><body>About us</body></html>"),
            "/hidden": (200, HTML, BROKEN),
            "/admin": (302, [("Location", "https://accounts.other.test/login")], ""),
            "/robots.txt": lambda *_: (200, [("Content-Type", "text/plain")], f"User-agent: *\nDisallow: /admin\nSitemap: {self.origin}/sitemap.xml\n"),
            "/sitemap.xml": lambda *_: (200, [("Content-Type", "application/xml")], f"<urlset><url><loc>{self.origin}/hidden</loc></url></urlset>"),
            "/api/data": reflecting_cors,
            "/static/app.js": (200, [("Content-Type", "text/javascript")], "console.log(1)"),
        })

    def framing(self):
        return [("X-Frame-Options", "DENY")] if self.framing_fixed else []


class Cli:
    """A project directory and the environment `sec` runs in, pointed at a fixture website."""

    def __init__(self, test, website, account=None, **policy):
        self.folder = pathlib.Path(tempfile.mkdtemp())
        self.project = self.folder / "project"
        self.project.mkdir()
        self.audit = self.folder / "traffic.jsonl"
        (self.folder / "policy.json").write_text(json.dumps(support.local_policy(website.port, **policy)), encoding="utf-8")

        if account:
            (self.folder / "account.json").write_text(json.dumps(account), encoding="utf-8")

        kept = {name: value for name, value in os.environ.items() if "proxy" not in name.lower()}
        self.env = {
            **kept,
            "SEC_PROJECT": str(self.project),
            "SEC_POLICY": str(self.folder / "policy.json"),
            "SEC_AUDIT": str(self.audit),
            "SEC_ACCOUNT": str(self.folder / "account.json"),
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        test.addCleanup(lambda: subprocess.run(["rm", "-rf", str(self.folder)]))

    def run(self, *arguments):
        ran = subprocess.run([sys.executable, str(support.SEC / "sec.py"), *arguments], env=self.env, capture_output=True, text=True, timeout=120)

        return ran.returncode, ran.stdout + ran.stderr

    def read(self, name):
        return json.loads((self.project / name).read_text(encoding="utf-8"))

    def write(self, name, text):
        (self.project / name).parent.mkdir(parents=True, exist_ok=True)
        (self.project / name).write_text(text, encoding="utf-8")


FRAMING_SCRIPT = """import assess, sys
answer = assess.fetch("GET", assess.origin() + "/")
print("X-Frame-Options:", assess.header(answer, "X-Frame-Options"))
sys.exit(0 if assess.header(answer, "X-Frame-Options") == [] else 1)
"""


def finding_arguments(cli, origin, **changes):
    fields = {
        "title": "The home page can be framed by any site",
        "category": "CLNT",
        "url": f"{origin}/",
        "cvss": "CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:U/C:N/I:L/A:N",
        "summary": "No X-Frame-Options header or frame-ancestors directive is sent, so the page can be overlaid.",
        "evidence": "GET / answers 200 with neither header.",
        "fix": "Send Content-Security-Policy: frame-ancestors 'none' on every page.",
        "repro": "framing.py",
        **changes,
    }
    steps = ["--step", "Request the home page", "--step", "Read the response headers"]

    return ["finding", "add", *[part for name, value in fields.items() if value is not None for part in (f"--{name}", value)], *steps]


class WithAShop(unittest.TestCase):
    def setUp(self):
        self.shop = Shop()
        self.addCleanup(self.shop.close)
        self.cli = Cli(self, self.shop, account={"username": "tester@example.com", "password": PASSWORD})
        self.cli.write("framing.py", FRAMING_SCRIPT)

    def paths(self, method=None):
        return [request["path"] for request in self.shop.seen(method)]


class Mapping(WithAShop):
    def test_maps_the_pages_links_robots_and_sitemap_reach(self):
        code, output = self.cli.run("map")
        found = self.cli.read("map.json")
        pages = {page["url"].removeprefix(self.shop.origin): page for page in found["pages"]}

        self.assertEqual(code, 0, output)
        self.assertEqual(set(pages), {"/", "/products", "/about", "/hidden", "/admin", "/products?id=1", "/products?id=2&sort=asc"})
        self.assertEqual(pages["/"]["title"], "Shop")
        self.assertEqual(pages["/hidden"]["source"], "sitemap")
        self.assertEqual(pages["/admin"]["source"], "robots")
        self.assertIn("7 pages", output)

    def test_only_reads_and_never_submits_a_form(self):
        self.cli.run("map")

        self.assertEqual(set(request["method"] for request in self.shop.requests), {"GET"})
        self.assertNotIn("/search", self.paths())
        self.assertNotIn("/login", self.paths())

    def test_leaves_alone_links_that_would_change_something(self):
        self.cli.run("map")
        skipped = {entry["url"].removeprefix(self.shop.origin) for entry in self.cli.read("map.json")["skipped"]}

        self.assertEqual(skipped, {"/logout", "/products/1/delete"})
        self.assertNotIn("/logout", self.paths())
        self.assertNotIn("/products/1/delete", self.paths())

    def test_notes_other_origins_without_following_them(self):
        self.cli.run("map")
        found = self.cli.read("map.json")
        admin = next(page for page in found["pages"] if page["url"].endswith("/admin"))

        self.assertEqual(admin["redirect"], {"to": "https://accounts.other.test/login", "inScope": False})
        self.assertEqual(found["external"], ["https://accounts.other.test/login", "https://cdn.other.test/lib.js", "https://partner.other.test/offers"])

    def test_lists_endpoints_with_the_parameters_seen_on_them(self):
        self.cli.run("map")
        endpoints = {(entry["method"], entry["url"].removeprefix(self.shop.origin)): entry for entry in self.cli.read("map.json")["endpoints"]}

        self.assertEqual(endpoints[("GET", "/products")]["params"], ["id", "sort"])
        self.assertEqual(endpoints[("POST", "/search")]["params"], ["go", "q"])
        self.assertEqual(endpoints[("POST", "/login")]["params"], ["csrf_token", "pass", "user"])
        self.assertIn(("GET", "/static/app.js"), endpoints)

    def test_stops_at_its_page_limit_and_says_so(self):
        _, output = self.cli.run("map", "--max-pages", "2")
        found = self.cli.read("map.json")

        self.assertEqual(len(found["pages"]), 2)
        self.assertTrue(found["limit"]["reached"])
        self.assertIn("the map is partial", output)

    def test_refuses_a_start_outside_the_scope(self):
        self.cli.run("map", "--start", "https://attacker.test/")
        found = self.cli.read("map.json")

        self.assertIn("https://attacker.test/", found["external"])
        self.assertNotIn("https://attacker.test/", [page["url"] for page in found["pages"]])


class Checking(WithAShop):
    def observed(self, *names):
        code, output = self.cli.run("check", *names)
        self.assertEqual(code, 0, output)

        return {item["id"]: item for item in self.cli.read("checks.json")["observations"]}

    def test_observes_what_the_headers_leave_out(self):
        self.cli.run("map")
        found = self.observed("headers")

        self.assertLessEqual({"csp-missing", "nosniff-missing", "framing-allowed", "referrer-policy-missing", "version-disclosed"}, set(found))
        self.assertNotIn("hsts-missing", found)
        self.assertEqual(found["version-disclosed"]["evidence"], "Server: nginx/1.18.0")
        self.assertEqual(found["version-disclosed"]["urls"], [f"{self.shop.origin}/"])
        self.assertGreater(len(found["csp-missing"]["urls"]), 3)

    def test_observes_cookie_flags_without_keeping_a_cookies_value(self):
        found = self.observed("cookies")

        self.assertLessEqual({"cookie-not-httponly:session", "cookie-no-samesite:session"}, set(found))
        self.assertNotIn("cookie-not-secure:session", found)
        self.assertNotIn("abc123", (self.cli.project / "checks.json").read_text(encoding="utf-8"))

    def test_observes_cors_that_trusts_any_origin(self):
        code, output = self.cli.run("check", "cors", "--url", f"{self.shop.origin}/api/data")
        [found] = self.cli.read("checks.json")["observations"]
        [request] = [request for request in self.shop.requests if request["path"] == "/api/data"]

        self.assertEqual((found["id"], found["severity"]), ("cors-reflects-with-credentials", "high"))
        self.assertEqual(request["headers"]["Origin"], "https://cors-check.invalid")
        self.assertEqual(request["method"], "GET")

    def test_observes_what_the_markup_gives_away(self):
        self.cli.run("map")
        found = self.observed("content")

        self.assertIn("error-trace", found)
        self.assertIn("sri-missing:https://cdn.other.test/lib.js", found)
        self.assertIn(f"password-over-http:{self.shop.origin}/login", found)
        self.assertIn(f"form-without-token:{self.shop.origin}/search", found)
        self.assertNotIn(f"form-without-token:{self.shop.origin}/login", found)

    def test_only_reads(self):
        self.cli.run("map")
        self.observed("headers", "cookies", "cors", "content")

        self.assertEqual(set(request["method"] for request in self.shop.requests), {"GET"})

    def test_calls_nothing_a_finding(self):
        _, output = self.cli.run("check", "headers")

        self.assertIn("None is a finding until it is recorded", output)
        self.assertFalse((self.cli.project / "findings.json").exists())

    def test_refuses_a_check_it_doesnt_have(self):
        code, output = self.cli.run("check", "exploit")

        self.assertEqual(code, 2)
        self.assertIn("isn't a check", output)

    def test_says_when_the_scanner_isnt_installed(self):
        self.cli.run("map")
        code, output = self.cli.run("check", "scan")

        self.assertEqual(code, 2)
        self.assertIn("the scanner's checks weren't run", output)


class TlsObservations(unittest.TestCase):
    def facts(self, **changes):
        accepted = {"accepted": True, "version": "TLSv1.3", "cipher": "TLS_AES_256_GCM_SHA384", "bits": 256}
        refused = {"accepted": False, "error": "alert protocol version"}
        base = {
            "protocols": {"TLSv1.0": refused, "TLSv1.1": refused, "TLSv1.2": accepted, "TLSv1.3": accepted},
            "certificate": {"trusted": True, "error": None, "notAfter": "Jan  1 00:00:00 2099 GMT"},
        }

        return {**base, **changes}

    def ids(self, facts):
        return [item["id"] for item in checks.tls_observations(facts, "https://shop.example.com")]

    def test_observes_nothing_of_a_sound_configuration(self):
        self.assertEqual(self.ids(self.facts()), [])

    def test_observes_legacy_protocols(self):
        legacy = {"accepted": True, "version": "TLSv1", "cipher": "AES128-SHA", "bits": 128}
        protocols = {**self.facts()["protocols"], "TLSv1.0": legacy, "TLSv1.1": legacy}

        self.assertEqual(self.ids(self.facts(protocols=protocols)), ["tls-legacy:TLSv1.0", "tls-legacy:TLSv1.1"])

    def test_doesnt_guess_about_a_version_this_machine_couldnt_offer(self):
        unknown = {"accepted": None, "error": "This machine can't offer it"}
        protocols = {**self.facts()["protocols"], "TLSv1.0": unknown, "TLSv1.1": unknown}

        self.assertEqual(self.ids(self.facts(protocols=protocols)), [])

    def test_observes_a_certificate_that_doesnt_verify_or_is_about_to_expire(self):
        untrusted = {"trusted": False, "error": "self-signed certificate"}
        expiring = {"trusted": True, "error": None, "notAfter": "Jan  1 00:00:00 2020 GMT"}

        self.assertEqual(self.ids(self.facts(certificate=untrusted)), ["tls-certificate-untrusted"])
        self.assertEqual(self.ids(self.facts(certificate=expiring)), ["tls-certificate-expiring"])

    def test_observes_weak_ciphers_and_no_modern_protocol(self):
        weak = {"accepted": True, "version": "TLSv1.2", "cipher": "DES-CBC-SHA", "bits": 56}
        refused = {"accepted": False, "error": "handshake failure"}

        self.assertEqual(self.ids(self.facts(protocols={**self.facts()["protocols"], "TLSv1.2": weak})), ["tls-weak-cipher"])
        self.assertEqual(self.ids(self.facts(protocols={name: refused for name in self.facts()["protocols"]})), ["tls-no-modern"])


class TheScannersPlan(unittest.TestCase):
    def test_holds_only_passive_jobs_and_only_reads(self):
        urls = ["https://shop.example.com/", "https://shop.example.com/about"]
        plan = scanner.plan(support.policy(), urls, "/tmp/out")
        kinds = [job["type"] for job in plan["jobs"]]
        [requestor] = [job for job in plan["jobs"] if job["type"] == "requestor"]

        self.assertEqual(kinds, list(scanner.PASSIVE_JOBS))
        self.assertFalse({"spider", "spiderAjax", "activeScan", "activeScan-config"} & set(kinds))
        self.assertEqual({request["method"] for request in requestor["requests"]}, {"GET"})
        self.assertEqual([request["url"] for request in requestor["requests"]], urls)
        self.assertEqual(plan["env"]["contexts"][0]["includePaths"], ["https://shop\\.example\\.com/.*"])

    def test_sends_zap_through_the_proxy(self):
        command = scanner.command("/tmp/plan.yaml", "/tmp/home")

        self.assertIn("network.connection.httpProxy.host=127.0.0.1", command)
        self.assertIn("network.connection.httpProxy.enabled=true", command)
        self.assertIn("-autorun", command)
        self.assertNotIn("-daemon", command)

    def test_reads_zaps_alerts_as_observations(self):
        [found] = scanner.observations(ZAP_REPORT)

        self.assertEqual((found["id"], found["severity"], found["check"]), ("zap-10038", "medium", "scan"))
        self.assertEqual(len(found["urls"]), 2)


class Recording(WithAShop):
    def test_records_a_finding_its_script_demonstrates(self):
        code, output = self.cli.run(*finding_arguments(self.cli, self.shop.origin))
        [finding] = self.cli.read("findings.json")["findings"]

        self.assertEqual(code, 0, output)
        self.assertIn("Recorded F-001 (medium)", output)
        self.assertEqual((finding["id"], finding["status"], finding["category"]), ("F-001", "recorded", "WSTG-CLNT"))
        self.assertEqual(finding["cvss"], {"vector": "CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:U/C:N/I:L/A:N", "score": 4.3})
        self.assertEqual(finding["lastRepro"]["exitCode"], 0)
        self.assertIn("X-Frame-Options: []", finding["lastRepro"]["output"])
        self.assertEqual((self.cli.project / "repro" / "F-001.py").read_text(encoding="utf-8"), FRAMING_SCRIPT)

    def test_runs_a_script_that_imports_assess_without_being_told_where_it_is(self):
        self.assertNotIn(str(support.SEC), self.cli.env.get("PYTHONPATH", ""))

        code, output = self.cli.run(*finding_arguments(self.cli, self.shop.origin))

        self.assertEqual(code, 0, output)
        self.assertNotIn("ModuleNotFoundError", output)

    def test_refuses_a_finding_its_script_doesnt_demonstrate(self):
        self.shop.framing_fixed = True
        code, output = self.cli.run(*finding_arguments(self.cli, self.shop.origin))

        self.assertEqual(code, 2)
        self.assertIn("The script exited 1, so the finding isn't demonstrated and wasn't recorded", output)
        self.assertFalse((self.cli.project / "findings.json").exists())
        self.assertFalse((self.cli.project / "repro" / "F-001.py").exists())

    def test_refuses_a_finding_outside_the_scope(self):
        code, output = self.cli.run(*finding_arguments(self.cli, self.shop.origin, url="https://attacker.test/"))

        self.assertEqual(code, 2)
        self.assertIn("outside the scope of this test", output)

    def test_refuses_a_script_or_a_finding_that_holds_the_accounts_password(self):
        self.cli.write("login.py", f"import sys\nPASSWORD = '{PASSWORD}'\nsys.exit(0)\n")
        code, output = self.cli.run(*finding_arguments(self.cli, self.shop.origin, repro="login.py"))

        self.assertEqual(code, 2)
        self.assertIn("The script holds the test account's password", output)

        code, output = self.cli.run(*finding_arguments(self.cli, self.shop.origin, evidence=f"Signed in with {PASSWORD} and saw it."))

        self.assertEqual(code, 2)
        self.assertIn("The finding holds the test account's password", output)

    def test_refuses_a_script_outside_the_project_or_of_another_kind(self):
        for script in ("../policy.json", "missing.py"):
            with self.subTest(script):
                code, output = self.cli.run(*finding_arguments(self.cli, self.shop.origin, repro=script))

                self.assertEqual(code, 2)
                self.assertIn("isn't a file in the project", output)

        self.cli.write("notes.txt", "not a script")
        code, output = self.cli.run(*finding_arguments(self.cli, self.shop.origin, repro="notes.txt"))

        self.assertIn("is a .py or a .sh file", output)

    def test_states_a_severity_when_there_is_no_vector(self):
        code, output = self.cli.run(*finding_arguments(self.cli, self.shop.origin, cvss=None, severity="low"))
        [finding] = self.cli.read("findings.json")["findings"]

        self.assertEqual((code, finding["severity"], finding["cvss"]), (0, "low", None))

        code, output = self.cli.run(*finding_arguments(self.cli, self.shop.origin, cvss=None))

        self.assertEqual(code, 2)
        self.assertIn("Give --cvss, or a --severity", output)

    def test_lets_a_script_read_the_account_without_writing_it_down(self):
        self.cli.write("account.py", "import assess, sys\nsys.exit(0 if assess.account()['password'] else 1)\n")
        code, output = self.cli.run(*finding_arguments(self.cli, self.shop.origin, repro="account.py"))

        self.assertEqual(code, 0, output)
        self.assertNotIn(PASSWORD, (self.cli.project / "findings.json").read_text(encoding="utf-8"))


class Redemonstrating(WithAShop):
    def setUp(self):
        super().setUp()
        self.cli.run(*finding_arguments(self.cli, self.shop.origin))

    def test_confirms_a_finding_that_still_reproduces(self):
        code, output = self.cli.run("repro")

        self.assertEqual(code, 0)
        self.assertIn("F-001  reproduced", output)
        self.assertEqual(self.cli.read("findings.json")["findings"][0]["status"], "confirmed")

    def test_fails_when_a_finding_was_fixed(self):
        self.shop.framing_fixed = True
        code, output = self.cli.run("repro", "--json")
        [result] = json.loads(output)["results"]

        self.assertEqual(code, 1)
        self.assertEqual((result["id"], result["reproduced"], result["exitCode"]), ("F-001", False, 1))
        self.assertEqual(self.cli.read("findings.json")["findings"][0]["status"], "unreproduced")

        self.shop.framing_fixed = False
        code, _ = self.cli.run("repro", "F-001")

        self.assertEqual(code, 0)
        self.assertEqual(self.cli.read("findings.json")["findings"][0]["status"], "confirmed")

    def test_leaves_a_rejected_finding_alone(self):
        code, output = self.cli.run("finding", "drop", "F-001", "--reason", "short")

        self.assertEqual(code, 2)

        self.cli.run("finding", "drop", "F-001", "--reason", "Framing is blocked by a frame-busting script the check didn't see.")
        before = len(self.shop.requests)
        code, output = self.cli.run("repro", "--json")

        self.assertEqual((code, json.loads(output)["results"]), (0, []))
        self.assertEqual(len(self.shop.requests), before)

    def test_gives_the_reviewer_the_claim_the_script_its_output_and_its_requests(self):
        self.cli.audit.write_text(
            "\n".join(json.dumps({"n": number, "method": "GET", "url": f"{self.shop.origin}/", "decision": "forwarded", "status": 200}) for number in (1, 2)) + "\n",
            encoding="utf-8",
        )
        finding = self.cli.read("findings.json")
        finding["findings"][0]["lastRepro"].update(auditFrom=1, auditTo=2)
        self.cli.write("findings.json", json.dumps(finding))
        code, output = self.cli.run("finding", "evidence", "F-001")
        evidence = json.loads(output)

        self.assertEqual(set(evidence), {"finding", "script", "exitCode", "output", "requestCount", "requests"})
        self.assertEqual(evidence["script"], FRAMING_SCRIPT)
        self.assertEqual([line["n"] for line in evidence["requests"]], [2])
        self.assertNotIn("fix", evidence["finding"])


class Reporting(WithAShop):
    SUMMARY = "The shop's public pages were tested while signed out. One weakness in how pages can be framed was found, and checkout could not be tested without an order."

    def setUp(self):
        super().setUp()
        self.cli.run(*finding_arguments(self.cli, self.shop.origin))

    def cover_everything(self):
        for category in ("INFO", "CONF", "IDNT", "ATHN", "ATHZ", "SESS", "INJT", "ERRH", "CRYP", "CLNT", "APIT"):
            self.cli.run("coverage", "set", category, "covered", "--note", "Mapped and checked every public page for this category.")

        self.cli.run("coverage", "set", "BUSL", "not-covered", "--note", "Checkout needs an order, which the test account can't place.")
        self.cli.run("coverage", "set", "WASM", "not-applicable", "--note", "The website serves no WebAssembly modules.")

    def test_wont_render_until_coverage_and_the_summary_are_stated(self):
        code, output = self.cli.run("report")

        self.assertEqual(code, 2)
        self.assertIn("Write summary.md", output)
        self.assertIn("State the coverage of WSTG-INFO", output)
        self.assertFalse((self.cli.project / "security-report.md").exists())

        code, output = self.cli.run("report", "--check")

        self.assertEqual(code, 1)

    def test_wont_accept_a_coverage_status_without_a_reason(self):
        code, output = self.cli.run("coverage", "set", "BUSL", "not-covered", "--note", "skipped")

        self.assertEqual(code, 2)
        self.assertIn("what was tested, or why it wasn't", output)

        code, output = self.cli.run("coverage", "set", "NOPE", "covered", "--note", "Mapped and checked every public page.")

        self.assertIn("isn't a category", output)

    def test_renders_markdown_with_findings_and_plain_coverage(self):
        self.cover_everything()
        self.cli.write("summary.md", self.SUMMARY)
        code, output = self.cli.run("report")
        text = (self.cli.project / "security-report.md").read_text(encoding="utf-8")

        self.assertEqual(code, 0, output)
        self.assertIn(f"# Security assessment of {self.shop.origin}", text)
        self.assertIn("## Summary\n\n1 findings: 1 medium.", text)
        self.assertIn("### F-001: The home page can be framed by any site (medium, CVSS 4.3)", text)
        self.assertIn("**Steps to reproduce**\n\n1. Request the home page\n2. Read the response headers", text)
        self.assertIn("**Suggested fix**", text)
        self.assertIn("`repro/F-001.py` exited 0", text)
        self.assertIn("Not fully covered: WSTG-BUSL (Business Logic).", text)
        self.assertIn("| WSTG-WASM WebAssembly Testing | not-applicable |", text)
        self.assertIn(f"Only {self.shop.origin} was tested", text)
        self.assertLess(text.index("## Summary"), text.index("## Findings"))
        self.assertLess(text.index("## Findings"), text.index("## Coverage"))

    def test_renders_sarif_with_the_score_tools_sort_by(self):
        self.cover_everything()
        self.cli.write("summary.md", self.SUMMARY)
        self.cli.run("report")
        sarif = self.cli.read("security-report.sarif")
        [run] = sarif["runs"]
        [rule] = run["tool"]["driver"]["rules"]
        [result] = run["results"]

        self.assertEqual(sarif["version"], "2.1.0")
        self.assertEqual((rule["id"], rule["properties"]["security-severity"]), ("F-001", "4.3"))
        self.assertIn("WSTG-CLNT", rule["properties"]["tags"])
        self.assertEqual((result["ruleId"], result["level"], result["ruleIndex"]), ("F-001", "warning", 0))
        self.assertEqual(result["locations"][0]["physicalLocation"]["artifactLocation"]["uri"], f"{self.shop.origin}/")

    def test_leaves_out_a_finding_that_no_longer_reproduces_and_says_so(self):
        self.cover_everything()
        self.cli.write("summary.md", self.SUMMARY)
        self.shop.framing_fixed = True
        self.cli.run("repro")
        code, output = self.cli.run("report")
        text = (self.cli.project / "security-report.md").read_text(encoding="utf-8")

        self.assertEqual(code, 0, output)
        self.assertIn("## Findings\n\nNo findings", text)
        self.assertIn("F-001: The home page can be framed by any site. Its script no longer reproduced it", text)
        self.assertEqual(self.cli.read("security-report.sarif")["runs"][0]["results"], [])

    def test_wont_render_a_finding_that_lost_its_script(self):
        self.cover_everything()
        self.cli.write("summary.md", self.SUMMARY)
        (self.cli.project / "repro" / "F-001.py").unlink()
        code, output = self.cli.run("report")

        self.assertEqual(code, 2)
        self.assertIn("F-001 has lost its script", output)

    def test_says_no_findings_and_lists_what_was_rejected(self):
        self.cover_everything()
        self.cli.write("summary.md", self.SUMMARY)
        self.cli.run("finding", "review", "F-001", "fail", "--note", "The script only shows a header is absent, and the page sends frame-ancestors.")
        code, output = self.cli.run("report")
        text = (self.cli.project / "security-report.md").read_text(encoding="utf-8")

        self.assertEqual(code, 0, output)
        self.assertIn("## Summary\n\nNo findings.", text)
        self.assertIn("## Findings\n\nNo findings", text)
        self.assertIn("## Not confirmed", text)
        self.assertIn("F-001: The home page can be framed by any site. The reviewer didn't confirm it", text)
        self.assertEqual(self.cli.read("security-report.sarif")["runs"][0]["results"], [])

    def test_wont_render_with_the_accounts_password_in_it(self):
        self.cover_everything()
        self.cli.write("summary.md", f"{self.SUMMARY} The test account's password was {PASSWORD}.")
        code, output = self.cli.run("report")

        self.assertEqual(code, 2)
        self.assertIn("The test account's password is written", output)

    def test_renders_a_forced_report_that_says_what_is_missing(self):
        code, output = self.cli.run("report", "--force")
        text = (self.cli.project / "security-report.md").read_text(encoding="utf-8")

        self.assertEqual(code, 0, output)
        self.assertIn("This assessment was stopped before it was finished", text)
        self.assertIn("No summary was written before the assessment was stopped.", text)
        self.assertIn("| WSTG-ATHN Authentication | not stated | The assessment ended before saying whether this was tested", text)
        self.assertIn("Not fully covered: WSTG-INFO (Information Gathering)", text)
        self.assertIn("### F-001", text)

    def test_doesnt_call_a_complete_report_cut_short_when_forced(self):
        self.cover_everything()
        self.cli.write("summary.md", self.SUMMARY)
        code, output = self.cli.run("report", "--force")

        self.assertEqual(code, 0, output)
        self.assertNotIn("stopped before it was finished", (self.cli.project / "security-report.md").read_text(encoding="utf-8"))

    def test_shows_the_script_that_re_demonstrates_each_finding(self):
        self.cover_everything()
        self.cli.write("summary.md", self.SUMMARY)
        self.cli.run("report")
        text = (self.cli.project / "security-report.md").read_text(encoding="utf-8")

        self.assertIn("````python\n" + FRAMING_SCRIPT.rstrip() + "\n````", text)

    def test_reads_the_audit_trail(self):
        lines = [
            {"n": 1, "at": "2026-11-26T10:00:00.000Z", "method": "GET", "url": f"{self.shop.origin}/", "decision": "forwarded", "reason": None, "status": 200, "error": None},
            {"n": 2, "at": "2026-11-26T10:00:01.000Z", "method": "GET", "url": "https://attacker.test/", "decision": "refused", "reason": "scope", "status": None, "error": None},
        ]
        self.cli.audit.write_text("\n".join(json.dumps(line) for line in lines) + "\n", encoding="utf-8")
        _, everything = self.cli.run("traffic")
        _, refused = self.cli.run("traffic", "--refused")

        self.assertEqual(len(everything.strip().splitlines()), 2)
        self.assertEqual(len(refused.strip().splitlines()), 1)
        self.assertIn("attacker.test", refused)
        self.assertIn("scope", refused)


class Retesting(WithAShop):
    """A finished test's bundle, run again in a project that holds nothing but the bundle."""

    def setUp(self):
        super().setUp()
        self.cli.run(*finding_arguments(self.cli, self.shop.origin))
        self.cli.write("map.json", json.dumps({"pages": [f"{self.shop.origin}/"]}))
        self.cli.run("bundle", "--out", str(self.cli.folder / "bundle.json"))
        self.bundle = json.loads((self.cli.folder / "bundle.json").read_text(encoding="utf-8"))
        self.later = Cli(self, self.shop, account={"username": "tester@example.com", "password": PASSWORD})

    def retest(self, bundle=None, cli=None):
        cli = cli or self.later
        (cli.folder / "bundle.json").write_text(json.dumps(self.bundle if bundle is None else bundle), encoding="utf-8")

        return cli.run("retest", "--bundle", str(cli.folder / "bundle.json"))

    def test_keeps_each_reported_finding_with_its_script_the_scope_and_the_map(self):
        [finding] = self.bundle["findings"]

        self.assertEqual(self.bundle["origin"], self.shop.origin)
        self.assertEqual(self.bundle["map"], {"pages": [f"{self.shop.origin}/"]})
        self.assertEqual((finding["id"], finding["repro"], finding["script"]), ("F-001", "repro/F-001.py", FRAMING_SCRIPT))
        self.assertNotIn(PASSWORD, json.dumps(self.bundle))

    def test_leaves_a_finding_the_report_left_out_out_of_the_bundle(self):
        self.cli.run("finding", "drop", "F-001", "--reason", "The page is framed on purpose by the owner's own portal.")
        self.cli.run("bundle", "--out", str(self.cli.folder / "bundle.json"))

        self.assertEqual(json.loads((self.cli.folder / "bundle.json").read_text(encoding="utf-8"))["findings"], [])

    def test_says_a_finding_still_reproduces(self):
        code, output = self.retest()
        [result] = self.later.read("retest.json")["results"]

        self.assertEqual(code, 0)
        self.assertIn("F-001  still reproduces", output)
        self.assertIn("1 of 1 findings still reproduce.", output)
        self.assertEqual((result["id"], result["reproduced"], result["exitCode"], result["severity"]), ("F-001", True, 0, "medium"))
        self.assertEqual(self.later.read("map.json"), self.bundle["map"])

    def test_says_a_finding_that_was_fixed_no_longer_reproduces(self):
        self.shop.framing_fixed = True
        code, output = self.retest()
        [result] = self.later.read("retest.json")["results"]

        self.assertEqual(code, 0)
        self.assertIn("F-001  no longer reproduces (exit 1)", output)
        self.assertIn("0 of 1 findings still reproduce.", output)
        self.assertEqual((result["reproduced"], result["exitCode"]), (False, 1))
        self.assertIn("X-Frame-Options: ['DENY']", result["output"])

    def test_sends_only_what_the_scripts_send(self):
        before = len(self.shop.requests)
        self.retest()

        self.assertEqual([(request["method"], request["path"]) for request in self.shop.requests[before:]], [("GET", "/")])

    def test_runs_nothing_of_a_bundle_from_a_test_of_another_website(self):
        elsewhere = Shop()
        self.addCleanup(elsewhere.close)
        before = len(self.shop.requests)
        code, output = self.retest(cli=Cli(self, elsewhere))

        self.assertEqual(code, 2)
        self.assertIn(f"The bundle is of a test of {self.shop.origin}", output)
        self.assertEqual((len(self.shop.requests), len(elsewhere.requests)), (before, 0))

    def test_runs_nothing_of_a_bundle_whose_script_would_land_outside_the_project(self):
        sound = self.bundle["findings"][0]
        before = len(self.shop.requests)

        for repro in ("../outside.py", "/tmp/lane-security/outside.py", "framing.txt", "."):
            with self.subTest(repro=repro):
                code, output = self.retest({**self.bundle, "findings": [sound, {**sound, "id": "F-002", "repro": repro}]})

                self.assertEqual(code, 2)
                self.assertIn("F-002's script isn't a .py or .sh file inside the project", output)
                self.assertFalse((self.later.project / "repro" / "F-001.py").exists())

        self.assertEqual(len(self.shop.requests), before)

    def test_refuses_a_file_that_isnt_a_bundle(self):
        for bundle in ({}, [], {**self.bundle, "version": 2}, {**self.bundle, "findings": [{"id": "F-001"}]}):
            with self.subTest(bundle=bundle):
                code, _ = self.retest(bundle)

                self.assertEqual(code, 2)


class TheScope(WithAShop):
    def test_is_shown_with_what_the_proxy_permits(self):
        code, output = self.cli.run("scope")

        self.assertEqual(code, 0)
        self.assertIn(f"Origin under test: {self.shop.origin}", output)
        self.assertIn("GET, HEAD, OPTIONS, POST, PUT, PATCH", output)

    def test_fails_plainly_without_a_policy(self):
        self.cli.env["SEC_POLICY"] = "/nonexistent/policy.json"
        code, output = self.cli.run("scope")

        self.assertEqual(code, 2)
        self.assertIn("The task's policy can't be read", output)



class TheGate(WithAShop):
    """What the host reads before it delivers: every script run again, and the evidence a reviewer is shown."""

    def setUp(self):
        super().setUp()
        self.cli.run(*finding_arguments(self.cli, self.shop.origin))
        self.out = self.cli.project.parent / "gate.json"

    def reading(self):
        code, output = self.cli.run("gate", "--out", str(self.out))
        self.assertEqual(code, 0, output)

        return json.loads(self.out.read_text(encoding="utf-8"))

    def test_runs_every_script_again_and_returns_the_evidence(self):
        before = len(self.shop.requests)
        reading = self.reading()
        [evidence] = reading["evidence"]

        self.assertEqual(len(self.shop.requests), before + 1)
        self.assertEqual(reading["reruns"], [{"id": "F-001", "title": "The home page can be framed by any site", "reproduced": True, "exitCode": 0}])
        self.assertEqual(evidence["finding"]["id"], "F-001")
        self.assertEqual(evidence["script"], FRAMING_SCRIPT)
        self.assertEqual(evidence["exitCode"], 0)
        self.assertNotIn("fix", evidence["finding"])
        self.assertEqual(self.cli.read("findings.json")["findings"][0]["status"], "confirmed")

    def test_leaves_a_finding_that_no_longer_reproduces_out_of_the_evidence(self):
        self.shop.framing_fixed = True
        reading = self.reading()

        self.assertEqual([(rerun["id"], rerun["reproduced"]) for rerun in reading["reruns"]], [("F-001", False)])
        self.assertEqual(reading["evidence"], [])

    def test_reports_the_coverage_and_what_keeps_the_report_from_rendering(self):
        self.cli.run("coverage", "set", "INFO", "covered", "--note", "Mapped and checked every public page for this category.")
        reading = self.reading()

        self.assertEqual(len(reading["coverage"]), 13)
        self.assertEqual(reading["coverage"][0], {"id": "WSTG-INFO", "name": "Information Gathering", "status": "covered", "note": "Mapped and checked every public page for this category."})
        self.assertEqual(reading["coverage"][1]["status"], "unset")
        self.assertEqual(len(reading["problems"]), 1)
        self.assertIn("Write summary.md", reading["problems"][0])

    def test_caps_the_requests_a_reviewer_is_shown(self):
        line = {"n": 1, "at": "2026-11-26T10:00:00.000Z", "method": "GET", "url": f"{self.shop.origin}/", "decision": "forwarded", "reason": None, "status": 200, "error": None}
        self.cli.write("noisy.py", "import json, os\nwith open(os.environ['SEC_AUDIT'], 'a') as trail:\n    trail.write((json.dumps(%r) + '\\n') * 100)\n" % line)
        code, output = self.cli.run(*finding_arguments(self.cli, self.shop.origin, repro="noisy.py"))
        self.assertEqual(code, 0, output)
        evidence = self.reading()["evidence"][1]

        self.assertEqual(evidence["requestCount"], 100)
        self.assertEqual(len(evidence["requests"]), 40)

    def test_refuses_findings_that_were_edited_into_something_else(self):
        data = self.cli.read("findings.json")
        data["findings"][0]["repro"] = "/bin/true"
        self.cli.write("findings.json", json.dumps(data))
        code, output = self.cli.run("gate", "--out", str(self.out))

        self.assertEqual(code, 2)
        self.assertIn("findings.json was edited by hand", output)

        self.cli.write("findings.json", "{not json")
        code, output = self.cli.run("gate", "--out", str(self.out))

        self.assertEqual(code, 2)
        self.assertIn("findings.json isn't valid JSON", output)

    def test_treats_a_coverage_row_edited_into_something_else_as_unset(self):
        self.cli.write("coverage.json", json.dumps({"rows": [{"id": "WSTG-INFO", "status": "covered", "note": "ok"}, {"id": "WSTG-CONF", "status": "done", "note": "Everything about the configuration was checked."}]}))
        reading = self.reading()

        self.assertEqual([row["status"] for row in reading["coverage"][:2]], ["unset", "unset"])


if __name__ == "__main__":
    unittest.main()
