"""Runs `sec replay` for real, with two test accounts, against a website on 127.0.0.1."""

import json
import urllib.parse
import unittest

import support
import test_cli

SIGNIN = support.AGENT / "skills" / "wstg-authorization" / "starters" / "signin.py"
FIRST = {"username": "alice@example.com", "password": "correct-horse-battery"}
SECOND = {"username": "bob@example.com", "password": "staple-gun-nine"}
ACCOUNTS = {**FIRST, "accounts": {"first": FIRST, "second": SECOND}}
SESSIONS = {FIRST["username"]: "a1ice", SECOND["username"]: "b0b"}
HTML = [("Content-Type", "text/html; charset=utf-8")]
ORDER = "<html><body>Order 1001 for Alice Example, card ending 4242</body></html>"
MARKER = "Alice Example"


class Orders(support.Website):
    """A shop whose order page checks only that there is a session, until `guarded` makes it check whose order it is."""

    def __init__(self):
        self.guarded = False
        super().__init__({"/login": self.login, "/orders/1001": self.order, "/about": (200, HTML, f"<html><body>Founded by {MARKER}</body></html>")})

    def login(self, method, path, headers):
        return 302, [("Set-Cookie", f"session={self.session}; Path=/; HttpOnly"), ("Location", "/")], ""

    def page(self, method, path, headers):
        if path == "/login" and self.requests[-1]["body"]:
            [email] = urllib.parse.parse_qs(self.requests[-1]["body"].decode())["email"]
            self.session = SESSIONS[email]

        return super().page(method, path, headers)

    def order(self, method, path, headers):
        session = headers.get("Cookie", "").removeprefix("session=")

        if session not in SESSIONS.values():
            return 302, [("Location", "/login")], ""

        if self.guarded and session != SESSIONS[FIRST["username"]]:
            return 404, HTML, "<html><body>Not found</body></html>"

        return 200, HTML, ORDER


class WithTwoAccounts(unittest.TestCase):
    def setUp(self):
        self.shop = Orders()
        self.addCleanup(self.shop.close)
        self.cli = test_cli.Cli(self, self.shop, account=ACCOUNTS)
        self.cli.write("signin.py", SIGNIN.read_text(encoding="utf-8"))
        self.order = f"{self.shop.origin}/orders/1001"

    def replay(self, *changes, url=None, marker=MARKER, account="second"):
        return self.cli.run("replay", "--as", account, "--url", url or self.order, "--marker", marker, "--signin", "signin.py", *changes)

    def findings(self):
        return self.cli.read("findings.json")["findings"] if (self.cli.project / "findings.json").exists() else []


class Replaying(WithTwoAccounts):
    def test_records_a_finding_when_the_second_account_is_given_the_firsts_content(self):
        code, output = self.replay()
        [finding] = self.findings()

        self.assertEqual(code, 0, output)
        self.assertIn("As the first account, which owns it: status 200, marker present", output)
        self.assertIn("As the second account: status 200, marker present", output)
        self.assertIn("Signed out: status 302, marker absent", output)
        self.assertIn("Recorded F-001 (medium), with repro/F-001.py", output)
        self.assertEqual((finding["category"], finding["cwe"], finding["url"], finding["repro"]), ("WSTG-ATHZ", 639, self.order, "repro/F-001.py"))
        self.assertIn("status 200, marker present", finding["evidence"])

    def test_records_the_script_that_makes_the_comparison_again(self):
        self.replay()
        script = (self.cli.project / "repro" / "F-001.py").read_text(encoding="utf-8")

        self.assertIn("def headers(account):", script)
        self.assertIn(f"assess.compare_access({self.order!r}, {MARKER!r}, owner='first', other='second', signin=headers)", script)
        self.assertEqual(self.cli.run("repro")[0], 0)

        self.shop.guarded = True
        code, output = self.cli.run("repro")

        self.assertEqual(code, 1)
        self.assertIn("F-001  DID NOT REPRODUCE (exit 1)", output)

    def test_only_reads_and_signs_in(self):
        self.replay()
        sent = {(request["method"], request["path"]) for request in self.shop.requests}

        self.assertEqual(sent, {("POST", "/login"), ("GET", "/orders/1001")})

    def test_keeps_no_password_no_session_and_none_of_the_content(self):
        _, output = self.replay()
        kept = output + (self.cli.project / "findings.json").read_text(encoding="utf-8") + (self.cli.project / "repro" / "F-001.py").read_text(encoding="utf-8")

        for secret in (FIRST["password"], SECOND["password"], *SESSIONS.values(), "4242"):
            self.assertNotIn(secret, kept)

    def test_records_nothing_when_the_second_account_is_refused(self):
        self.shop.guarded = True
        code, output = self.replay()

        self.assertEqual(code, 0, output)
        self.assertIn("As the second account: status 404, marker absent", output)
        self.assertIn("Access control held: the second account isn't given the first account's content.", output)
        self.assertIn("Nothing was recorded.", output)
        self.assertEqual(self.findings(), [])

    def test_records_nothing_of_content_a_signed_out_visitor_is_shown_too(self):
        code, output = self.replay(url=f"{self.shop.origin}/about")

        self.assertEqual(code, 2)
        self.assertIn("the content is public and no account's alone", output)
        self.assertEqual(self.findings(), [])

    def test_records_nothing_when_the_owners_own_answer_lacks_the_marker(self):
        code, output = self.replay(marker="Carol Example")

        self.assertEqual(code, 2)
        self.assertIn("The owner's own answer doesn't hold the marker", output)
        self.assertEqual(self.findings(), [])

    def test_doesnt_read_a_sign_in_that_fails_as_access_control_holding(self):
        self.cli.write("signin.py", "def headers(account):\n    raise RuntimeError('the form moved')\n")
        code, output = self.replay()

        self.assertEqual(code, 2)
        self.assertIn("The comparison showed nothing, so nothing was recorded.", output)
        self.assertIn("the form moved", output)
        self.assertNotIn("Access control held", output)

    def test_compares_the_other_way_round_too(self):
        code, output = self.replay("--owner", "second", account="first", marker="Order 1001")

        self.assertEqual(code, 0, output)
        self.assertIn("As the second account, which owns it: status 200, marker present", output)
        self.assertIn("As the first account: status 200, marker present", output)

    def test_refuses_what_isnt_a_comparison_before_sending_anything(self):
        cases = (
            (self.replay("--owner", "second"), "two different accounts"),
            (self.replay(url="http://127.0.0.1:1/orders/1001"), "outside the scope"),
            (self.replay(marker="Al"), "at least 4 characters"),
            (self.replay(marker=SECOND["password"]), "is a test account's password"),
            (self.replay("--signin", "missing.py"), "isn't a file in the project"),
        )

        for (code, output), problem in cases:
            with self.subTest(problem=problem):
                self.assertEqual(code, 2)
                self.assertIn(problem, output)

        self.cli.write("signin.py", "import assess\n")
        code, output = self.replay()

        self.assertEqual(code, 2)
        self.assertIn("must define headers(account)", output)
        self.assertEqual(self.shop.requests, [])

    def test_takes_a_severity_or_a_vector_in_place_of_its_own(self):
        code, output = self.replay("--severity", "high", "--title", "Any customer can read any order")
        [finding] = self.findings()

        self.assertEqual(code, 0, output)
        self.assertEqual((finding["severity"], finding["title"]), ("high", "Any customer can read any order"))


class WithOneAccount(unittest.TestCase):
    def setUp(self):
        self.shop = Orders()
        self.addCleanup(self.shop.close)

    def test_says_there_are_no_two_accounts_to_compare(self):
        for account in (FIRST, None):
            with self.subTest(account=account):
                cli = test_cli.Cli(self, self.shop, account=account)
                cli.write("signin.py", SIGNIN.read_text(encoding="utf-8"))
                code, output = cli.run("replay", "--as", "second", "--url", f"{self.shop.origin}/orders/1001", "--marker", MARKER, "--signin", "signin.py")

                self.assertEqual(code, 2)
                self.assertIn("so there are no two accounts to compare", output)

        self.assertEqual(self.shop.requests, [])


class TheAccountFile(WithTwoAccounts):
    SHOW = "import assess, json\nprint(json.dumps([assess.accounts(), assess.account()['username'], assess.account('second')['username'], assess.account('third')]))\n"

    def show(self, cli):
        cli.write("show.py", self.SHOW)

        return cli.run("finding", "add", "--title", "Accounts are readable", "--category", "ATHZ", "--url", f"{self.shop.origin}/", "--summary", "A summary of it.", "--evidence", "Some evidence.", "--fix", "Fix it please.", "--repro", "show.py", "--severity", "low", "--step", "Run it")

    def test_gives_scripts_the_first_account_by_default_and_the_second_by_name(self):
        self.show(self.cli)
        [finding] = self.findings()

        self.assertEqual(json.loads(finding["lastRepro"]["output"]), [["first", "second"], FIRST["username"], SECOND["username"], None])

    def test_refuses_a_script_or_a_finding_that_holds_either_accounts_password(self):
        for password in (FIRST["password"], SECOND["password"]):
            with self.subTest(password=password):
                self.cli.write("leaky.py", f"import sys\nPASSWORD = {password!r}\nsys.exit(0)\n")
                code, output = self.cli.run(*test_cli.finding_arguments(self.cli, self.shop.origin, repro="leaky.py"))

                self.assertEqual(code, 2)
                self.assertIn("holds the test account's password", output)

    def test_still_reads_an_account_file_that_holds_one_account(self):
        cli = test_cli.Cli(self, self.shop, account=FIRST)
        cli.write("show.py", "import assess, json\nprint(json.dumps([assess.accounts(), assess.account()['username'], assess.account('second')]))\n")
        cli.run("finding", "add", "--title", "Accounts are readable", "--category", "ATHZ", "--url", f"{self.shop.origin}/", "--summary", "A summary of it.", "--evidence", "Some evidence.", "--fix", "Fix it please.", "--repro", "show.py", "--severity", "low", "--step", "Run it")
        [finding] = cli.read("findings.json")["findings"]

        self.assertEqual(json.loads(finding["lastRepro"]["output"]), [["first"], FIRST["username"], None])


if __name__ == "__main__":
    unittest.main()
