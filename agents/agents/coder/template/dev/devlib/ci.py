"""Pulls the failing step, the first error and the failing tests out of whole CI job logs."""

import json
import re
from pathlib import Path

from .context import DevError, task_dir, write_json

CI_DIRECTORY = "ci"
FAILURES_FILE = "failures.json"
SUMMARY_FILE = "ci/summary.json"
CONTEXT_BEFORE = 5
CONTEXT_AFTER = 25
MAX_FAILING_TESTS = 50
MAX_LINE_CHARS = 400
TIMESTAMP = re.compile(r"^\ufeff?\d{4}-\d{2}-\d{2}T[\d:.]+Z ")
ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
GROUP = re.compile(r"^##\[group\](.*)$")
STEP_ERROR = re.compile(r"^##\[error\](.*)$")
EXIT_CODE_ERROR = re.compile(r"^##\[error\]Process completed with exit code \d+")
ERROR_LINE = re.compile(
    r"(^|\s)(error(\[[A-Z]\d+\])?:|Error:|ERROR[: ]|FAIL(ED)?\b|FAILURE\b|Traceback \(most recent call last\)|panic:|fatal:|npm ERR!|ERR_[A-Z_]+|AssertionError|Exception\b|✕|✗|×)"
    r"|error TS\d+|\berror\s+[A-Z]+\d+\b"
    r"|^[\w./@-]+\.\w+:\d+(:\d+)?: ",
)
FAILING_TESTS = (
    re.compile(r"^\s*FAIL\s+(\S+\.(?:test|spec)\.[cm]?[jt]sx?(?:\s+>\s+.+)?)"),
    re.compile(r"^\s*(?:✕|✗|×)\s+(.+?)(?:\s+\(?\d+(?:\.\d+)?\s*m?s\)?)?$"),
    re.compile(r"^\s*●\s+(.+ › .+)$"),
    re.compile(r"^(?:FAILED|ERROR)\s+(\S+::\S+)"),
    re.compile(r"^\s*--- FAIL: (\S+)"),
    re.compile(r"^test (\S+) \.\.\. FAILED$"),
    re.compile(r"^rspec (\S+)"),
    re.compile(r"^(\S+ > \S+)(?:\(\))? FAILED$"),
)


def clean_lines(text: str) -> list[str]:
    return [ANSI.sub("", TIMESTAMP.sub("", line)).rstrip() for line in text.splitlines()]


def _clip(line: str) -> str:
    return line if len(line) <= MAX_LINE_CHARS else line[:MAX_LINE_CHARS] + "…"


def summarize_log(text: str) -> dict:
    """
    Reads one job's whole log for what failed.

    :param text: The log, as GitHub Actions serves it, with or without its timestamps.
    :return: The step that was running when the first error appeared, the first error with the
        lines around it, the tests the log names as failing, and how many lines look like errors.
    """
    lines = clean_lines(text)
    error_indexes = [index for index, line in enumerate(lines) if ERROR_LINE.search(line) and not EXIT_CODE_ERROR.match(line)]
    exit_index = next((index for index, line in enumerate(lines) if EXIT_CODE_ERROR.match(line)), None)
    first = error_indexes[0] if error_indexes else exit_index
    before = CONTEXT_BEFORE if error_indexes else CONTEXT_AFTER
    step = None

    for index, line in enumerate(lines):
        group = GROUP.match(line)

        if group and (first is None or index <= first):
            step = group.group(1).removeprefix("Run ").strip() or step

    tests: list[str] = []

    for line in lines:
        name = next((match.group(1).strip() for pattern in FAILING_TESTS if (match := pattern.search(line))), None)

        if name and name not in tests:
            tests.append(name)

    return {
        "failedStep": step if first is not None else None,
        "firstError": None
        if first is None
        else {
            "line": first + 1,
            "text": _clip(STEP_ERROR.sub(r"\1", lines[first]).strip()),
            "context": [_clip(line) for line in lines[max(0, first - before) : first + CONTEXT_AFTER + 1]],
        },
        "failingTests": tests[:MAX_FAILING_TESTS],
        "errorLines": len(error_indexes),
        "lines": len(lines),
    }


def _jobs(paths: list[str]) -> list[dict]:
    directory = task_dir() / CI_DIRECTORY

    if paths:
        return [{"job": Path(path).stem, "log": path, "path": Path(path)} for path in paths]

    try:
        failures = json.loads((directory / FAILURES_FILE).read_text())
    except (OSError, ValueError):
        failures = [{"job": log.stem, "log": log.name} for log in sorted(directory.glob("*.log"))]

    return [{**failure, "path": directory / failure["log"]} for failure in failures if isinstance(failure, dict) and "log" in failure]


def summarize(paths: list[str]) -> list[dict]:
    """
    Summarizes the logs of a pull request's failed CI jobs.

    :param paths: The logs to read, or none for every log the host wrote to the task's `ci/`.
    :return: One summary per job, with the job's name, workflow, failed steps and link when the
        host recorded them.
    :raises DevError: When there is no log to read.
    """
    jobs = _jobs(paths)

    if not jobs:
        raise DevError(f"No CI logs in {task_dir() / CI_DIRECTORY}. Pass a log file's path.")

    summaries = []

    for job in jobs:
        path = job.pop("path")

        try:
            summaries.append({**job, **summarize_log(path.read_text(errors="replace"))})
        except OSError as error:
            raise DevError(f"Couldn't read {path}: {error.strerror}") from error

    return summaries


def describe(summaries: list[dict]) -> str:
    lines = []

    for summary in summaries:
        lines.append(f"== {summary.get('workflow', 'CI')} / {summary['job']} ({summary['log']}, {summary['lines']} lines)")

        if summary.get("steps"):
            lines.append(f"Failed steps: {', '.join(summary['steps'])}")

        if summary["failedStep"]:
            lines.append(f"Running when it failed: {summary['failedStep']}")

        if summary["failingTests"]:
            lines.append("Failing tests:")
            lines += [f"  {test}" for test in summary["failingTests"]]

        error = summary["firstError"]

        if error:
            found = f"First error, at line {error['line']} of {summary['errorLines']} error lines" if summary["errorLines"] else f"No line looks like an error, so here is the log up to the failure at line {error['line']}"
            lines.append(f"{found}:")
            lines += [f"  {line}" for line in error["context"]]
        else:
            lines.append("No line looks like an error. Read the end of the log.")

    return "\n".join(lines)


def run(arguments, _root) -> int:
    summaries = summarize(arguments.logs)

    if not arguments.logs:
        write_json(SUMMARY_FILE, summaries)

    print(json.dumps(summaries, indent=2) if arguments.json else describe(summaries))

    return 0
