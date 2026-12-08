"""Scans the lines a task changed for secrets with gitleaks and for unsafe code with semgrep."""

import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

from .changes import changed_files, changed_lines, on_changed_line, resolve_base
from .context import write_json

SCAN_FILE = "scan.json"
RULES = Path(__file__).resolve().parent.parent / "rules" / "security.yml"
REPOSITORY_RULES = (".semgrep.yml", ".semgrep.yaml", ".semgrep")
SCAN_TIMEOUT_SECONDS = 300
MAX_MESSAGE_CHARS = 300


def _tool(variable: str, name: str) -> str | None:
    return shutil.which(os.environ.get(variable, name))


def _secrets(binary: str, root: Path, files: list[str]) -> list[dict]:
    """
    Runs gitleaks over copies of the changed files, so it reads the working tree rather than history.

    INVARIANT: findings are redacted by gitleaks itself, so a secret never reaches the report.

    :param binary: The gitleaks executable.
    :param root: The repository's root.
    :param files: The changed files' paths from the root.
    :return: One finding per secret, with its file, line and rule.
    """
    with tempfile.TemporaryDirectory(prefix="dev-scan-") as copy:
        for path in files:
            (Path(copy) / path).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(root / path, Path(copy) / path)

        report = Path(copy).with_suffix(".json")
        command = [binary, "dir", copy, "--report-format", "json", "--report-path", str(report), "--redact", "--no-banner", "--exit-code", "0", "--log-level", "error"]
        config = root / ".gitleaks.toml"

        subprocess.run([*command, *(["--config", str(config)] if config.is_file() else [])], capture_output=True, timeout=SCAN_TIMEOUT_SECONDS, check=True)

        try:
            leaks = json.loads(report.read_text() or "[]")
        finally:
            report.unlink(missing_ok=True)

        return [
            {
                "tool": "gitleaks",
                "rule": leak.get("RuleID", ""),
                "file": os.path.relpath(leak.get("File", ""), copy),
                "line": leak.get("StartLine", 0),
                "endLine": leak.get("EndLine", leak.get("StartLine", 0)),
                "message": leak.get("Description", "A secret"),
            }
            for leak in leaks
        ]


def _unsafe_code(binary: str, root: Path, files: list[str]) -> list[dict]:
    configs = [os.environ.get("DEV_SEMGREP_CONFIG", str(RULES)), *(name for name in REPOSITORY_RULES if (root / name).exists())]
    command = [binary, "scan", "--json", "--quiet", "--metrics=off", "--disable-version-check", "--no-git-ignore"]
    done = subprocess.run([*command, *(part for config in configs for part in ("--config", config)), *files], cwd=root, capture_output=True, text=True, timeout=SCAN_TIMEOUT_SECONDS)
    results = json.loads(done.stdout or "{}").get("results", [])

    return [
        {
            "tool": "semgrep",
            "rule": result.get("check_id", "").split(".")[-1],
            "file": result.get("path", ""),
            "line": result.get("start", {}).get("line", 0),
            "endLine": result.get("end", {}).get("line", 0),
            "message": " ".join(result.get("extra", {}).get("message", "").split())[:MAX_MESSAGE_CHARS],
        }
        for result in results
    ]


def scan(root: Path, base_revision: str | None, secrets_only: bool) -> dict:
    """
    Scans a task's changed files and keeps the findings on lines the task changed, in `scan.json`.

    :param root: The repository's root.
    :param base_revision: The revision to measure the change from, or None for the task's base.
    :param secrets_only: Whether to skip semgrep, which is slower.
    :return: What was written to `scan.json`: which tools ran, their findings, and whether the
        changed lines are clean.
    """
    base = resolve_base(root, base_revision)
    files = changed_files(root, base)
    scanners = [("gitleaks", _tool("DEV_GITLEAKS", "gitleaks"), _secrets)]
    scanners += [] if secrets_only else [("semgrep", _tool("DEV_SEMGREP", "semgrep"), _unsafe_code)]
    tools: dict[str, str] = {}
    findings: list[dict] = []

    for name, binary, scanner in scanners:
        if binary is None:
            tools[name] = "missing"
        elif not files:
            tools[name] = "ran"
        else:
            try:
                findings += scanner(binary, root, files)
                tools[name] = "ran"
            except (subprocess.SubprocessError, ValueError, OSError) as error:
                tools[name] = f"failed: {type(error).__name__}"

    lines = {path: changed_lines(root, base, path) for path in {finding["file"] for finding in findings}}
    kept = [finding for finding in findings if on_changed_line(lines[finding["file"]], finding["line"], finding["endLine"])]
    report = {"base": base, "files": len(files), "tools": tools, "findings": kept, "clean": not kept}

    write_json(SCAN_FILE, report)

    return report


def describe(report: dict) -> str:
    lines = [f"{finding['file']}:{finding['line']}: [{finding['tool']} {finding['rule']}] {finding['message']}" for finding in report["findings"]]
    lines += [f"{tool} is {state}, so it scanned nothing." for tool, state in report["tools"].items() if state != "ran"]
    verdict = f"{len(report['findings'])} FINDINGS" if report["findings"] else "clean" if "ran" in report["tools"].values() else "nothing scanned"
    lines.append(f"dev scan: {verdict} on the changed lines of {report['files']} files")

    return "\n".join(lines)


def run(arguments, root: Path) -> int:
    report = scan(root, arguments.base, arguments.secrets)

    print(json.dumps(report, indent=2) if arguments.json else describe(report))

    return 0 if report["clean"] else 1
