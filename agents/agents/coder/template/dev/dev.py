#!/usr/bin/env python3
"""dev: the checks a coding agent runs on its work before it finishes."""

import argparse
import sys

from devlib import check, ci, detect, ledger, prove, record, scan, shot
from devlib.check import ALL_KINDS, CHECK_KINDS, DEFAULT_TIMEOUT_SECONDS
from devlib.context import DevError, repo_root

USAGE_EXIT_CODE = 2
REPOSITORY_COMMANDS = {"detect": detect.run, "check": check.run, "prove": prove.run, "scan": scan.run}
TASK_COMMANDS = {"ci": ci.run, "shot": shot.run, "record": record.run, "ledger": ledger.run}


def parser() -> argparse.ArgumentParser:
    """
    Describes the command line: one subcommand per check, each writing its result under the task directory.

    :return: The parser.
    """
    root = argparse.ArgumentParser(prog="dev", description=__doc__)
    commands = root.add_subparsers(dest="subcommand", required=True, metavar="command")
    base = argparse.ArgumentParser(add_help=False)

    base.add_argument("--base", help="the revision the change is measured from (default: the task's base commit)")

    found = commands.add_parser("detect", help="find the repository's install, format, lint, typecheck, test and build commands")
    found.add_argument("--json", action="store_true", help="print everything found as JSON")

    checked = commands.add_parser("check", parents=[base], help="run the checks of the projects you changed; writes checks.json; exits 1 when one fails")
    checked.add_argument("--only", help=f"comma-separated kinds to run, of {', '.join(ALL_KINDS)} (default: {', '.join(CHECK_KINDS)})")
    checked.add_argument("--all", action="store_true", help="check every project, not only the changed ones")
    checked.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT_SECONDS, help="seconds each command may run")

    logs = commands.add_parser("ci", help="pull the failing step, first error and failing tests out of the CI logs in the task directory")
    logs.add_argument("logs", nargs="*", help="log files to read instead of the task's ci/ directory")
    logs.add_argument("--json", action="store_true", help="print the summaries as JSON")

    proved = commands.add_parser("prove", parents=[base], help="confirm new tests fail without your fix; writes prove.json; exits 1 when they don't")
    proved.add_argument("--test", action="append", required=True, help="a test file or directory you added or changed, which stays in place (repeatable)")
    proved.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT_SECONDS, help="seconds each run may take")
    proved.add_argument("test_command", nargs=argparse.REMAINDER, metavar="-- command", help="the command that runs those tests")

    page = commands.add_parser("shot", help="screenshot a page of a running dev server into the task's shots/")
    page.add_argument("url")
    page.add_argument("--name", help="the screenshot's file name, without .png")
    page.add_argument("--width", type=int, default=1280)
    page.add_argument("--height", type=int, default=800)
    page.add_argument("--full-page", action="store_true", help="capture the whole scrollable page")
    page.add_argument("--wait-for", help="a CSS selector to wait for before the capture")
    page.add_argument("--wait-ms", type=int, default=0, help="extra milliseconds to wait before the capture")
    page.add_argument("--json", action="store_true", help="print the result as JSON")

    video = commands.add_parser("record", help="record a page of a running dev server as a WebM video into the task's recordings/")
    video.add_argument("url")
    video.add_argument("--name", help="the video's file name, without .webm")
    video.add_argument("--seconds", type=float, default=5, help="seconds to record once the page settles, at most 60")
    video.add_argument("--width", type=int, default=1280)
    video.add_argument("--height", type=int, default=720)
    video.add_argument("--wait-for", help="a CSS selector to wait for before recording")
    video.add_argument("--wait-ms", type=int, default=0, help="extra milliseconds to wait before recording")
    video.add_argument("--json", action="store_true", help="print the result as JSON")

    scanned = commands.add_parser("scan", parents=[base], help="scan the lines you changed for secrets and unsafe code; writes scan.json; exits 1 on findings")
    scanned.add_argument("--secrets", action="store_true", help="only look for secrets, which is fast")
    scanned.add_argument("--json", action="store_true", help="print the report as JSON")

    rows = commands.add_parser("ledger", help="list the task's acceptance rows, or add one")
    rows.add_argument("action", nargs="?", choices=("list", "add"), default="list")
    rows.add_argument("text", nargs="*", help="the new row: one observable thing the finished work does")

    return root


def main(argv: list[str]) -> int:
    arguments = parser().parse_args(argv)

    try:
        if arguments.subcommand in REPOSITORY_COMMANDS:
            return REPOSITORY_COMMANDS[arguments.subcommand](arguments, repo_root())

        return TASK_COMMANDS[arguments.subcommand](arguments, None)
    except DevError as error:
        print(f"dev {arguments.subcommand}: {error}", file=sys.stderr)

        return USAGE_EXIT_CODE


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
