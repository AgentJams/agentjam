"""Tests the code review's steps on a repository made here, with no website, policy or network."""

import hashlib
import importlib.util
import io
import json
import os
import pathlib
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest import mock

import support

import codereview

# WARNING: this is the key AWS publishes as an example, put together here so that no file holds it whole.
FAKE_KEY = "AKIA" + "IOSFODNN7EXAMPLE"
APP = "import subprocess\n\n\ndef run(command):\n    return subprocess.call(command, shell=True)\n"
SETTINGS = f'AWS_ACCESS_KEY_ID = "{FAKE_KEY}"\n'
HAS_ANALYSERS = all(importlib.util.find_spec(name) for name in ("bandit", "detect_secrets"))


def archive(files, extra=()):
    """A repository's archive as GitHub serves it, with everything under one top-level directory."""

    data = io.BytesIO()

    with tarfile.open(fileobj=data, mode="w:gz") as tar:
        for name, text in files.items():
            member = tarfile.TarInfo(f"owner-shop-abc123/{name}")
            member.size = len(text.encode())
            tar.addfile(member, io.BytesIO(text.encode()))

        for member in extra:
            tar.addfile(member)

    return data.getvalue()


class Review:
    """A project directory with a repository's archive in it, and `sec` run with no policy to read."""

    def __init__(self, test, files, extra=()):
        self.folder = pathlib.Path(tempfile.mkdtemp())
        self.project = self.folder / "project"
        self.project.mkdir()
        (self.project / "repo.tar.gz").write_bytes(archive(files, extra))
        self.env = {
            **os.environ,
            "SEC_PROJECT": str(self.project),
            "SEC_POLICY": str(self.folder / "no-policy.json"),
            "SEC_REDACTIONS": str(self.folder / "scanned-secrets.json"),
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        test.addCleanup(lambda: subprocess.run(["rm", "-rf", str(self.folder)]))

    def run(self, *arguments):
        ran = subprocess.run([sys.executable, str(support.SEC / "sec.py"), "code", *arguments], env=self.env, capture_output=True, text=True, timeout=300)

        return ran.returncode, ran.stdout + ran.stderr

    def unpacked(self):
        code, output = self.run("unpack", "--archive", "repo.tar.gz")
        assert code == 0, output

        return self

    def scanned(self, results):
        (self.project / "static.json").write_text(json.dumps({"results": results, "unavailable": []}), encoding="utf-8")

        return self

    def read(self, name):
        return (self.project / name).read_text(encoding="utf-8")


def finding(**changes):
    fields = {
        "title": "A command is built from input and run through a shell",
        "severity": "high",
        "cwe": "78",
        "file": "app/run.py",
        "line": "5",
        "why": "run() passes its argument to a shell, so whoever controls it chooses the command.",
        "fix": "Pass the command as a list and drop shell=True.",
        **changes,
    }

    return ["add", *[part for name, value in fields.items() for part in (f"--{name}", value)]]


class Unpacking(unittest.TestCase):
    def test_it_unpacks_the_repository_without_its_top_directory_and_needs_no_policy(self):
        review = Review(self, {"app/run.py": APP, "README.md": "# Shop\n"})

        code, output = review.run("unpack", "--archive", "repo.tar.gz")

        self.assertEqual(code, 0, output)
        self.assertIn("Unpacked 2 file(s) into repo/", output)
        self.assertEqual(review.read("repo/app/run.py"), APP)

    def test_it_leaves_out_links_and_refuses_a_member_that_would_land_outside_the_repository(self):
        link = tarfile.TarInfo("owner-shop-abc123/passwd")
        link.type = tarfile.SYMTYPE
        link.linkname = "/etc/passwd"
        review = Review(self, {"app/run.py": APP}, extra=[link])

        code, output = review.run("unpack", "--archive", "repo.tar.gz")

        self.assertEqual(code, 0, output)
        self.assertFalse((review.project / "repo" / "passwd").exists())

        escaping = tarfile.TarInfo("owner-shop-abc123/../../escaped.txt")
        review = Review(self, {"app/run.py": APP}, extra=[escaping])

        code, output = review.run("unpack", "--archive", "repo.tar.gz")

        self.assertEqual(code, 2, output)
        self.assertIn("couldn't be unpacked", output)
        self.assertFalse((review.folder / "escaped.txt").exists())

    def test_it_unpacks_a_repository_only_once(self):
        review = Review(self, {"app/run.py": APP}).unpacked()

        self.assertEqual(review.run("unpack", "--archive", "repo.tar.gz")[0], 2)


class Scanning(unittest.TestCase):
    def test_it_reads_each_analysers_report_into_one_shape(self):
        bandit = {"results": [{"test_id": "B602", "filename": "repo/app/run.py", "line_number": 5, "issue_severity": "HIGH", "issue_confidence": "HIGH", "issue_text": "subprocess call with shell=True", "issue_cwe": {"id": 78}}]}
        secrets = {"results": {"repo/settings.py": [{"type": "AWS Access Key", "filename": "repo/settings.py", "hashed_secret": "abc", "line_number": 1}]}}

        self.assertEqual(
            codereview.bandit_results(bandit),
            [{"tool": "bandit", "rule": "B602", "file": "app/run.py", "line": 5, "severity": "high", "confidence": "high", "message": "subprocess call with shell=True", "cwe": 78}],
        )
        self.assertEqual(
            codereview.secret_results(secrets),
            [{"tool": "detect-secrets", "rule": "AWS Access Key", "file": "settings.py", "line": 1, "severity": "high", "message": "Possible AWS Access Key", "hash": "abc"}],
        )

    def test_the_secret_scanner_is_told_never_to_try_what_it_finds(self):
        self.assertIn("--no-verify", codereview.ANALYSERS["detect-secrets"])

    def test_an_analyser_that_cant_run_is_named_instead_of_read_as_finding_nothing(self):
        review = Review(self, {"app/run.py": APP}).unpacked()

        with mock.patch.dict(os.environ, {"SEC_PROJECT": str(review.project), "SEC_REDACTIONS": review.env["SEC_REDACTIONS"]}), mock.patch.dict(codereview.ANALYSERS, {"bandit": ["-c", "import sys; sys.exit('bandit is not installed')"]}):
            static = codereview.scan()

        self.assertIn({"tool": "bandit", "reason": "bandit is not installed"}, static["unavailable"])
        self.assertIn("bandit gave no complete result: bandit is not installed", codereview.scan_summary(static))

    def test_it_reads_each_secret_found_back_by_its_hash_and_writes_them_outside_the_project_for_the_host(self):
        padded = "c2VjcmV0LXRva2VuLXZhbHVl" + "=="
        settings = f'{SETTINGS}TOKEN = "{padded}"\n'
        review = Review(self, {"app/run.py": APP, "settings.py": settings}).unpacked()
        report = {
            "results": {
                "repo/settings.py": [
                    {"type": "AWS Access Key", "hashed_secret": hashlib.sha1(FAKE_KEY.encode()).hexdigest(), "line_number": 1},
                    {"type": "Base64 High Entropy String", "hashed_secret": hashlib.sha1(padded.encode()).hexdigest(), "line_number": 2},
                    {"type": "Secret Keyword", "hashed_secret": "not-on-the-line", "line_number": 1},
                ],
                "repo/../escaped.py": [{"type": "Secret Keyword", "hashed_secret": "abc", "line_number": 1}],
            },
        }
        analysers = {"bandit": ["-c", "print('{}')"], "detect-secrets": ["-c", f"print({json.dumps(json.dumps(report))})"]}

        with mock.patch.dict(os.environ, {"SEC_PROJECT": str(review.project), "SEC_REDACTIONS": review.env["SEC_REDACTIONS"]}), mock.patch.dict(codereview.ANALYSERS, analysers):
            static = codereview.scan()

        written = pathlib.Path(review.env["SEC_REDACTIONS"])

        self.assertEqual(json.loads(written.read_text(encoding="utf-8")), sorted([FAKE_KEY, padded]))
        self.assertFalse(written.is_relative_to(review.project))
        self.assertNotIn(FAKE_KEY, review.read("static.json"))
        self.assertEqual(len(static["results"]), 4)

    def test_it_refuses_to_scan_before_the_repository_is_unpacked(self):
        code, output = Review(self, {"app/run.py": APP}).run("scan")

        self.assertEqual(code, 2)
        self.assertIn("repo/ doesn't exist yet", output)

    @unittest.skipUnless(HAS_ANALYSERS, "bandit and detect-secrets aren't installed")
    def test_the_analysers_find_the_shell_call_and_the_key_and_keep_only_a_hash_of_the_key(self):
        review = Review(self, {"app/run.py": APP, "settings.py": SETTINGS}).unpacked()

        code, output = review.run("scan")
        static = json.loads(review.read("static.json"))
        found = {(result["tool"], result["rule"], result["file"], result["line"]) for result in static["results"]}

        self.assertEqual(code, 0, output)
        self.assertEqual(static["unavailable"], [])
        self.assertIn(("bandit", "B602", "app/run.py", 5), found)
        self.assertIn(("detect-secrets", "AWS Access Key", "settings.py", 1), found)
        self.assertIn("high bandit B602 app/run.py:5", output)
        self.assertNotIn(FAKE_KEY, output + review.read("static.json"))
        self.assertIn(hashlib.sha1(FAKE_KEY.encode()).hexdigest(), review.read("static.json"))


class Recording(unittest.TestCase):
    def setUp(self):
        key = {"tool": "detect-secrets", "rule": "AWS Access Key", "file": "settings.py", "line": 1, "severity": "high", "message": "Possible AWS Access Key", "hash": hashlib.sha1(FAKE_KEY.encode()).hexdigest()}
        self.review = Review(self, {"app/run.py": APP, "settings.py": SETTINGS}).unpacked().scanned([key])

    def test_it_records_a_finding_that_points_at_a_line_of_the_repository(self):
        code, output = self.review.run(*finding())

        self.assertEqual(code, 0, output)
        self.assertIn("Recorded C-001", output)
        self.assertEqual(json.loads(self.review.read("code-findings.json"))[0]["file"], "app/run.py")
        self.assertIn("C-001 high app/run.py:5", self.review.run("list")[1])

    def test_it_refuses_a_finding_that_points_nowhere_in_the_repository(self):
        refusals = [
            (finding(file="../repo.tar.gz"), "isn't a file in repo/"),
            (finding(file="app/missing.py"), "isn't a file in repo/"),
            (finding(line="40"), "has 5 line(s)"),
            (finding(why=" "), "--why is empty"),
        ]

        for arguments, reason in refusals:
            code, output = self.review.run(*arguments)

            self.assertEqual(code, 2, output)
            self.assertIn(reason, output)

        self.assertFalse((self.review.project / "code-findings.json").exists())

    def test_it_refuses_a_finding_that_quotes_a_secret_the_scan_found(self):
        code, output = self.review.run(*finding(file="settings.py", line="1", why=f'The key "{FAKE_KEY}" is committed.'))

        self.assertEqual(code, 2, output)
        self.assertIn("--why repeats a secret from the repository", output)
        self.assertNotIn(FAKE_KEY, output)

    def test_it_refuses_a_finding_that_quotes_a_secret_the_scan_found_with_characters_a_token_stops_at(self):
        padded = "c2VjcmV0LXRva2VuLXZhbHVl" + "=="
        key = {"tool": "detect-secrets", "rule": "Base64 High Entropy String", "file": "settings.py", "line": 1, "severity": "high", "message": "Possible Base64 High Entropy String", "hash": hashlib.sha1(padded.encode()).hexdigest()}
        self.review.scanned([key])

        code, output = self.review.run(*finding(why=f'It holds "{padded}".'))

        self.assertEqual(code, 2, output)
        self.assertIn("--why repeats a secret from the repository", output)

    def test_it_drops_a_finding_and_numbers_the_next_one_after_the_last(self):
        self.review.run(*finding())
        self.review.run(*finding(title="Another"))

        self.assertEqual(self.review.run("drop", "C-001")[0], 0)
        self.assertEqual(self.review.run("drop", "C-009")[0], 2)

        self.review.run(*finding(title="A third"))

        self.assertEqual([kept["id"] for kept in json.loads(self.review.read("code-findings.json"))], ["C-002", "C-003"])

    def test_the_report_waits_for_a_summary_that_quotes_no_secret_and_then_holds_every_finding(self):
        self.review.run(*finding())

        code, output = self.review.run("report", "--check")

        self.assertEqual(code, 1, output)
        self.assertIn("summary.md is missing", output)

        (self.review.project / "summary.md").write_text(f"The key {FAKE_KEY} was found.", encoding="utf-8")

        self.assertIn("summary.md repeats a secret", self.review.run("report", "--check")[1])

        (self.review.project / "summary.md").write_text("Read app/ and the settings. The templates weren't read.", encoding="utf-8")
        code, output = self.review.run("report", "--check", "--repository", "owner/shop")
        report = self.review.read("code-review.md")

        self.assertEqual(code, 0, output)
        self.assertIn("# Code review of owner/shop", report)
        self.assertIn("### C-001: A command is built from input and run through a shell", report)
        self.assertIn("- Severity: high, CWE-78", report)
        self.assertIn("- Where: `app/run.py`, line 5", report)
        self.assertIn("**Fix:** Pass the command as a list and drop shell=True.", report)
        self.assertIn("The templates weren't read.", report)

    def test_the_report_counts_only_what_the_reviewer_confirmed_and_lists_the_rest_apart(self):
        self.review.run(*finding())
        self.review.run(*finding(title="A second shell call", line="4"))
        self.review.run(*finding(title="Never reviewed", line="3"))
        (self.review.project / "summary.md").write_text("Read app/.", encoding="utf-8")

        self.assertEqual(self.review.run("review", "C-001", "pass", "--note", "Line 5 passes its argument to a shell.")[0], 0)
        self.assertEqual(self.review.run("review", "C-002", "fail", "--note", "Line 4 is a blank line.")[0], 0)
        self.assertEqual(self.review.run("review", "C-009", "pass")[0], 2)
        self.assertEqual(self.review.run("review", "C-001")[0], 2)

        code, output = self.review.run("report", "--repository", "owner/shop")
        report = self.review.read("code-review.md")
        found, apart = report.split("## Not confirmed")
        kept = {kept["id"]: kept for kept in json.loads(self.review.read("code-findings.json"))}

        self.assertEqual(code, 0, output)
        self.assertIn("### C-001", found)
        self.assertNotIn("### C-002", found)
        self.assertIn("### C-002: A second shell call", apart)
        self.assertIn("**Reviewer:** Line 4 is a blank line.", apart)
        self.assertIn("### C-003: Never reviewed", apart)
        self.assertIn("**Reviewer:** It was never reviewed.", apart)
        self.assertEqual((kept["C-001"]["confirmed"], kept["C-002"]["confirmed"]), (True, False))
        self.assertNotIn("confirmed", kept["C-003"])

    def test_a_report_with_nothing_found_says_so(self):
        (self.review.project / "summary.md").write_text("Read everything.", encoding="utf-8")

        self.assertEqual(self.review.run("report", "--check")[0], 0)
        self.assertIn("No findings.", self.review.read("code-review.md"))


if __name__ == "__main__":
    unittest.main()
