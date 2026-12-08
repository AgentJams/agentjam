"""Tests the attack surface monitor against a shop on 127.0.0.1 that changes between runs."""

import json
import unittest

import support
import test_cli

READ_ONLY = {"methods": ["GET", "HEAD", "OPTIONS"], "writeMethods": []}
NEW_PAGE = "<html><head><title>Beta</title></head><body><form action='/beta/signup' method='post'><input name='email'></form></body></html>"


class Monitoring(unittest.TestCase):
    def setUp(self):
        self.shop = test_cli.Shop()
        self.addCleanup(self.shop.close)
        self.cli = test_cli.Cli(self, self.shop, **READ_ONLY)

    def watch(self, *arguments):
        return self.cli.run("monitor", *arguments)

    def baseline(self):
        code, output = self.watch()
        self.assertEqual(code, 0, output)
        self.cli.write("previous.json", json.dumps(self.cli.read("surface-snapshot.json")))

    def test_the_first_run_records_the_surface_and_reports_no_change(self):
        code, output = self.watch()
        snapshot = self.cli.read("surface-snapshot.json")
        result = self.cli.read("surface-changes.json")

        self.assertEqual(code, 0, output)
        self.assertTrue(result["baseline"])
        self.assertEqual(result["changes"], [])
        self.assertIn(f"{self.shop.origin}/products", snapshot["pages"])
        self.assertIn(f"POST {self.shop.origin}/login (csrf_token, pass, user)", snapshot["forms"])
        self.assertIn("https://partner.other.test", " ".join(snapshot["external"]))
        self.assertTrue(snapshot["observations"])
        self.assertIn("This is the first run", output)
        self.assertEqual(self.cli.read("map.json")["origin"], self.shop.origin)
        self.assertEqual(self.cli.read("checks.json")["checks"], ["headers", "tls", "cookies"])

    def test_it_only_reads_and_never_submits_a_form(self):
        self.watch()

        self.assertEqual({request["method"] for request in self.shop.seen()}, {"GET"})
        self.assertNotIn("/search", [request["path"] for request in self.shop.seen()])

    def test_a_website_that_didnt_change_reports_nothing(self):
        self.baseline()

        code, output = self.watch("--previous", "previous.json")

        self.assertEqual(code, 0, output)
        self.assertEqual(self.cli.read("surface-changes.json")["changes"], [])
        self.assertIn("Nothing changed since the previous run.", output)
        self.assertNotIn("## ", self.cli.project.joinpath("surface-changes.md").read_text(encoding="utf-8"))

    def test_it_reports_only_what_was_added_removed_or_changed(self):
        self.baseline()
        before = self.cli.read("surface-snapshot.json")

        self.shop.framing_fixed = True
        self.shop.pages["/beta"] = (200, test_cli.HTML, NEW_PAGE)
        self.shop.pages["/about"] = (200, test_cli.HTML, "<html><head><title>About</title></head><body><a href='/beta'>Beta</a></body></html>")
        self.shop.pages["/products"] = (403, test_cli.HTML, "<html><body>Forbidden</body></html>")

        code, output = self.watch("--previous", "previous.json")
        changes = self.cli.read("surface-changes.json")["changes"]
        report = self.cli.project.joinpath("surface-changes.md").read_text(encoding="utf-8")
        told = {(change["area"], change["change"], change["item"]) for change in changes}

        self.assertEqual(code, 0, output)
        self.assertIn(("pages", "added", f"{self.shop.origin}/beta (200)"), told)
        self.assertIn(("forms", "added", f"POST {self.shop.origin}/beta/signup (email)"), told)
        self.assertIn(("pages", "changed", f"{self.shop.origin}/products (403)"), told)
        self.assertIn(("pages", "removed", f"{self.shop.origin}/products?id=1 (200)"), told)
        framing = [change for change in changes if change["area"] == "observations" and "can be framed" in change["item"]]
        self.assertEqual([change["change"] for change in framing], ["changed"])
        self.assertNotEqual(framing[0]["item"], framing[0]["was"])
        self.assertIn(f"- Added: {self.shop.origin}/beta (200)", report)
        self.assertIn(f"- Changed: {self.shop.origin}/products (403) (was {self.shop.origin}/products (200))", report)
        self.assertNotIn(f"{self.shop.origin}/about", report)
        self.assertEqual(len(changes), len([line for line in report.splitlines() if line.startswith("- ")]))
        self.assertNotEqual(before, self.cli.read("surface-snapshot.json"))

    def test_a_snapshot_of_another_website_is_refused_before_anything_is_sent(self):
        self.baseline()
        self.cli.write("previous.json", json.dumps({**self.cli.read("surface-snapshot.json"), "origin": "https://other.example.com"}))
        sent = len(self.shop.seen())

        code, output = self.watch("--previous", "previous.json")

        self.assertEqual(code, 2, output)
        self.assertIn("isn't a snapshot of", output)
        self.assertEqual(len(self.shop.seen()), sent)

    def test_a_website_that_doesnt_answer_is_a_problem_and_not_an_empty_surface(self):
        self.baseline()
        kept = self.cli.read("surface-snapshot.json")
        self.shop.close()

        code, output = self.watch("--previous", "previous.json")

        self.assertEqual(code, 2, output)
        self.assertIn("gave no page to read", output)
        self.assertEqual(self.cli.read("surface-snapshot.json"), kept)


if __name__ == "__main__":
    unittest.main()
