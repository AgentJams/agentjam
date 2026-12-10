"""Runs a repository's own checks on the projects a task changed."""

import os
import shlex
import signal
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath

from .changes import changed_files, deleted_files, resolve_base
from .context import git, tail, task_dir, write_json
from .detect import detect, pre_commit_hook

HOOKS_KIND = "hooks"
HOOKS_COMMAND = "git hook run pre-commit"
CHECK_KINDS = ("typecheck", "lint", "test", HOOKS_KIND)
ALL_KINDS = ("format", *CHECK_KINDS, "build")
DEFAULT_TIMEOUT_SECONDS = 900
TIMED_OUT_EXIT_CODE = 124
CHECKS_FILE = "checks.json"
LOGS_DIRECTORY = "checks"


def owning_project(projects: list[dict], path: str) -> dict | None:
    """
    Finds the project a file belongs to: the deepest directory with commands that holds it.

    :param projects: The repository's projects, each with its path from the root.
    :param path: The file's path from the repository's root.
    :return: The project, or None when no project holds the file.
    """
    parents = {str(parent) for parent in PurePosixPath(path).parents}
    holding = [project for project in projects if project["path"] in parents]

    return max(holding, key=lambda project: len(PurePosixPath(project["path"]).parts), default=None)


def command_from_root(project: str, command: str) -> str:
    return command if project == "." else f"cd {shlex.quote(project)} && {command}"


def describe_commands(commands: list[str]) -> list[str]:
    return ["Commands run, as a reviewer would run them from the repository's root:", *(f"  {command}" for command in commands)] if commands else []


def run_command(command: str, cwd: Path, timeout: float, log: Path) -> dict:
    """
    Runs one shell command in its own process group, with its output kept in a log file.

    :param command: The command, as a shell would take it.
    :param cwd: The directory to run it in.
    :param timeout: How many seconds it may run before its whole process group is killed.
    :param log: The file its combined output is written to.
    :return: Its exit code, `TIMED_OUT_EXIT_CODE` when it ran out of time, how long it took, and
        the end of its output.
    """
    started = time.monotonic()
    log.parent.mkdir(parents=True, exist_ok=True)

    with log.open("w") as output:
        process = subprocess.Popen(
            command,
            shell=True,
            cwd=cwd,
            stdout=output,
            stderr=subprocess.STDOUT,
            stdin=subprocess.DEVNULL,
            start_new_session=True,
            env={**os.environ, "CI": "true"},
        )

        try:
            exit_code, timed_out = process.wait(timeout=timeout), False
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()
            exit_code, timed_out = TIMED_OUT_EXIT_CODE, True

    return {
        "exitCode": exit_code,
        "timedOut": timed_out,
        "seconds": round(time.monotonic() - started, 1),
        "tail": tail(log.read_text(errors="replace")),
    }


def check(root: Path, base_revision: str | None, kinds: tuple[str, ...], everything: bool, timeout: float) -> dict:
    """
    Runs the checks of every project a task changed, and records how each ended in `checks.json`.

    :param root: The repository's root.
    :param base_revision: The revision to measure the change from, or None for the task's base.
    :param kinds: Which kinds of command to run, in order.
    :param everything: Whether to check every project rather than only the changed ones.
    :param timeout: How many seconds each command may run.
    :return: What was written to `checks.json`: the changed files, each command's result, the
        changed files no project holds, and whether every command passed.
    """
    base = resolve_base(root, base_revision)
    changed = changed_files(root, base)
    touched = [*changed, *deleted_files(root, base)]
    projects = detect(root)["projects"]
    owners = [owning_project(projects, path) for path in touched]
    selected = projects if everything else [project for project in projects if project in owners]
    logs = task_dir() / LOGS_DIRECTORY
    results = []

    def run_check(path: str, kind: str, command: str):
        if any(result["project"] == path and result["command"] == command for result in results):
            return

        log = logs / f"{len(results) + 1}-{kind}.log"
        print(f"$ {command}  ({path})", flush=True)

        outcome = run_command(command, root / path, timeout, log)
        results.append({"project": path, "kind": kind, "command": command, "rerun": command_from_root(path, command), "log": str(log), **outcome})

    for project in selected:
        for kind in kinds:
            if command := project["commands"].get(kind):
                run_check(project.get("runIn", {}).get(kind, project["path"]), kind, command)

    # WARNING: the hook checks what is staged, so the whole change is staged for it first.
    if HOOKS_KIND in kinds and touched and pre_commit_hook(root):
        git(["add", "--all"], root)
        run_check(".", HOOKS_KIND, HOOKS_COMMAND)

    report = {
        "base": base,
        "head": git(["rev-parse", "HEAD"], root).strip(),
        "ranAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "changed": changed,
        "unchecked": sorted(path for path, owner in zip(touched, owners) if owner is None),
        "results": results,
        "passed": all(result["exitCode"] == 0 for result in results),
    }

    write_json(CHECKS_FILE, report)

    return report


def describe(report: dict) -> str:
    lines = []

    for result in report["results"]:
        ended = "passed" if result["exitCode"] == 0 else "timed out" if result["timedOut"] else f"failed with exit code {result['exitCode']}"
        lines.append(f"{result['kind']} in {result['project']}: {ended} in {result['seconds']}s: {result['command']}")

        if result["exitCode"] != 0:
            lines += [result["tail"].rstrip(), f"(whole output: {result['log']})"]

    if not report["changed"]:
        lines.append("Nothing differs from the base commit.")
    elif not report["results"]:
        lines.append("No check command covers the changed files. Run `dev detect`, then check the change the way the repository's README or CI does.")

    if report["unchecked"] and report["results"]:
        lines.append(f"No project's checks cover: {', '.join(report['unchecked'][:10])}")

    lines.append("dev check: passed" if report["passed"] else "dev check: FAILED")
    lines += describe_commands([result["rerun"] for result in report["results"]])

    return "\n".join(lines)


def run(arguments, root: Path) -> int:
    kinds = tuple(kind for kind in ALL_KINDS if kind in arguments.only.split(",")) if arguments.only else CHECK_KINDS
    report = check(root, arguments.base, kinds, arguments.all, arguments.timeout)

    print(describe(report))

    return 0 if report["passed"] else 1
