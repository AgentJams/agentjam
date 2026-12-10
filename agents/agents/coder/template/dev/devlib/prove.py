"""Shows that a new test fails without the fix it tests, by running it with the fix taken out."""

import shlex
import shutil
import signal
import tempfile
from pathlib import Path

from .changes import changed_files, deleted_files, resolve_base
from .check import command_from_root, describe_commands, run_command
from .context import DevError, git, task_dir, write_json

PROVE_FILE = "prove.json"
LOGS_DIRECTORY = "prove"


def _is_test(path: str, tests: list[str]) -> bool:
    return any(path == test or path.startswith(test.rstrip("/") + "/") for test in tests)


def _interrupted(_signal, _frame):
    raise KeyboardInterrupt


def without_fix(root: Path, base: str, fix_files: list[str], removed: list[str], action):
    """
    Runs an action with a task's fix taken out of the working tree, then puts the fix back.

    Postcondition: every file is as it was before the call, whether the action finished, raised or
    was interrupted, and the git index was never touched.

    :param root: The repository's root.
    :param base: The commit the fix is measured from.
    :param fix_files: The changed files that aren't tests, which go back to how the base has them.
    :param removed: The files the fix deleted, which come back while the action runs.
    :param action: What to run without the fix.
    :return: What the action returned.
    """
    backup = Path(tempfile.mkdtemp(prefix="dev-prove-"))
    handlers = {name: signal.signal(name, _interrupted) for name in (signal.SIGINT, signal.SIGTERM)}

    try:
        for path in fix_files:
            (backup / path).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(root / path, backup / path)

        for path in [*fix_files, *removed]:
            in_base = git(["ls-tree", "--name-only", base, "--", path], root, check=False).strip() != ""

            if in_base:
                git(["restore", "--source", base, "--worktree", "--", path], root)
            else:
                (root / path).unlink()

        return action()
    finally:
        for path in removed:
            (root / path).unlink(missing_ok=True)

        for path in fix_files:
            (root / path).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(backup / path, root / path)

        shutil.rmtree(backup, ignore_errors=True)

        for name, handler in handlers.items():
            signal.signal(name, handler)


def prove(root: Path, base_revision: str | None, tests: list[str], command: str, timeout: float) -> dict:
    """
    Runs a test command with a task's fix and again without it, and records both in `prove.json`.

    :param root: The repository's root.
    :param base_revision: The revision to measure the fix from, or None for the task's base.
    :param tests: The test files or directories the task added or changed, which stay in place.
    :param command: The command that runs those tests.
    :param timeout: How many seconds each run may take.
    :return: Both runs, the files taken out for the second, and whether the tests pass with the fix
        and fail without it.
    :raises DevError: When a test path doesn't exist, or nothing but tests changed.
    """
    missing = [test for test in tests if not (root / test).exists()]

    if missing:
        raise DevError(f"No such test path: {', '.join(missing)}")

    base = resolve_base(root, base_revision)
    fix_files = [path for path in changed_files(root, base) if not _is_test(path, tests)]
    removed = [path for path in deleted_files(root, base) if not _is_test(path, tests)]

    if not fix_files and not removed:
        raise DevError("Nothing but the tests differs from the base commit, so there is no fix to take out.")

    logs = task_dir() / LOGS_DIRECTORY
    with_fix = run_command(command, root, timeout, logs / "with-fix.log")

    report = {
        "command": command,
        "rerun": command_from_root(".", command),
        "tests": tests,
        "base": base,
        "revertedFiles": [*fix_files, *removed],
        "withFix": with_fix,
        "withoutFix": None,
        "proved": False,
    }

    if with_fix["exitCode"] == 0:
        report["withoutFix"] = without_fix(root, base, fix_files, removed, lambda: run_command(command, root, timeout, logs / "without-fix.log"))
        report["proved"] = report["withoutFix"]["exitCode"] != 0 and not report["withoutFix"]["timedOut"]

    write_json(PROVE_FILE, report)

    return report


def describe(report: dict) -> str:
    return "\n".join([_outcome(report), *describe_commands([report["rerun"]])])


def _outcome(report: dict) -> str:
    with_fix, without = report["withFix"], report["withoutFix"]

    if with_fix["exitCode"] != 0:
        return f"NOT PROVED: the command fails with the fix in place (exit code {with_fix['exitCode']}).\n{with_fix['tail'].rstrip()}"

    if report["proved"]:
        return (
            f"PROVED: the command passes with the fix, and fails with exit code {without['exitCode']} once "
            f"{len(report['revertedFiles'])} changed files are back to the base commit.\n{without['tail'].rstrip()}"
        )

    reason = "timed out" if without["timedOut"] else "still passes"

    return f"NOT PROVED: the command {reason} without the fix, so the tests don't cover what the fix changes. Reverted: {', '.join(report['revertedFiles'])}"


def run(arguments, root: Path) -> int:
    command = [token for index, token in enumerate(arguments.test_command) if index > 0 or token != "--"]

    if not command:
        raise DevError("Give the command that runs the tests after --, such as: dev prove --test tests/coupons.test.ts -- pnpm exec vitest run tests/coupons.test.ts")

    report = prove(root, arguments.base, arguments.test, command[0] if len(command) == 1 else shlex.join(command), arguments.timeout)

    print(describe(report))

    return 0 if report["proved"] else 1
