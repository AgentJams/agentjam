"""Runs the starter scripts the skills hand a model, against a website on 127.0.0.1."""

import ast
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
import urllib.parse

import support

SKILLS = support.AGENT / "skills"
REPRO = SKILLS / "assessment-workflow" / "starters" / "repro.py"
ACCESS = SKILLS / "wstg-authorization" / "starters" / "access.py"
PASSWORD = "correct-horse-battery"
ACCOUNT = {"username": "tester@example.com", "password": PASSWORD}
HTML = [("Content-Type", "text/html; charset=utf-8")]
ACCOUNT_PAGE = "<html><body>Orders for tester <a href='/logout'>Sign out</a></body></html>"


class Site(support.Website):
    """A website whose home page can send the header the first starter looks for, and whose account page can ask for a session."""

    def __init__(self):
        self.sniffing_fixed = False
        self.account_guarded = False
        super().__init__({"/": self.home, "/login": self.login, "/account": self.account})

    def home(self, *_):
        return 200, [*HTML, *([("X-Content-Type-Options", "nosniff")] if self.sniffing_fixed else [])], "<html><body>Shop</body></html>"

    def login(self, method, path, headers):
        return 302, [("Set-Cookie", "session=s3ss10n; Path=/; HttpOnly"), ("Location", "/account")], ""

    def account(self, method, path, headers):
        if self.account_guarded and "session=s3ss10n" not in headers.get("Cookie", ""):
            return 302, [("Location", "/login")], ""

        return 200, HTML, ACCOUNT_PAGE


class Starters(unittest.TestCase):
    def setUp(self):
        self.site = Site()
        self.addCleanup(self.site.close)
        self.folder = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(lambda: subprocess.run(["rm", "-rf", str(self.folder)]))
        (self.folder / "project").mkdir()
        (self.folder / "policy.json").write_text(json.dumps(support.local_policy(self.site.port)), encoding="utf-8")
        (self.folder / "account.json").write_text(json.dumps(ACCOUNT), encoding="utf-8")

    def run_script(self, script, account=True):
        kept = {name: value for name, value in os.environ.items() if "proxy" not in name.lower()}
        env = {
            **kept,
            "SEC_PROJECT": str(self.folder / "project"),
            "SEC_POLICY": str(self.folder / "policy.json"),
            "SEC_AUDIT": str(self.folder / "traffic.jsonl"),
            "SEC_ACCOUNT": str(self.folder / ("account.json" if account else "none.json")),
            "PYTHONPATH": str(support.SEC),
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        ran = subprocess.run([sys.executable, str(script)], env=env, cwd=self.folder / "project", capture_output=True, text=True, timeout=60)

        return ran.returncode, ran.stdout + ran.stderr

    def test_every_starter_is_python_that_parses(self):
        starters = sorted(SKILLS.glob("*/starters/*.py"))

        self.assertGreaterEqual(len(starters), 3)

        for starter in starters:
            ast.parse(starter.read_text(encoding="utf-8"), filename=str(starter))

    def test_no_starter_holds_a_host_of_its_own(self):
        for starter in sorted(SKILLS.glob("*/starters/*.py")):
            text = starter.read_text(encoding="utf-8")

            self.assertIn("assess.origin()", text, starter.name)
            self.assertNotRegex(text, r"https?://", starter.name)

    def test_the_first_starter_exits_zero_only_while_the_header_is_missing(self):
        code, output = self.run_script(REPRO)

        self.assertEqual(code, 0, output)
        self.assertIn("X-Content-Type-Options: not sent", output)

        self.site.sniffing_fixed = True
        code, output = self.run_script(REPRO)

        self.assertEqual(code, 1, output)
        self.assertIn("X-Content-Type-Options: ['nosniff']", output)

    def test_the_first_starter_doesnt_read_a_failed_request_as_a_weakness(self):
        self.site.close()
        code, output = self.run_script(REPRO)

        self.assertEqual(code, 1, output)
        self.assertIn("No answer from the website", output)

    def test_the_access_starter_exits_zero_only_while_the_page_needs_no_session(self):
        code, output = self.run_script(ACCESS)

        self.assertEqual(code, 0, output)
        self.assertIn("Signed out:  status 200, marker present", output)

        self.site.account_guarded = True
        code, output = self.run_script(ACCESS)

        self.assertEqual(code, 1, output)
        self.assertIn("Signed out:  status 302, marker absent", output)
        self.assertIn("Signed in:   status 200, marker present", output)

    def test_the_access_starter_signs_in_from_the_account_file_and_never_prints_the_password(self):
        self.site.account_guarded = True
        code, output = self.run_script(ACCESS)
        [login] = self.site.seen("POST")

        self.assertEqual(urllib.parse.parse_qs(login["body"].decode()), {"email": [ACCOUNT["username"]], "password": [PASSWORD]})
        self.assertNotIn(PASSWORD, output)
        self.assertNotIn(PASSWORD, ACCESS.read_text(encoding="utf-8"))
        self.assertNotIn("s3ss10n", output)

    def test_the_access_starter_runs_signed_out_when_no_account_was_given(self):
        code, output = self.run_script(ACCESS, account=False)

        self.assertEqual(code, 0, output)
        self.assertNotIn("Signed in:", output)
        self.assertEqual(self.site.seen("POST"), [])


if __name__ == "__main__":
    unittest.main()
