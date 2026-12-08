"""Reviews a repository's code in a sandbox with no network: unpacks it, runs the static analysers over it, and keeps what the reviewer records.

Nothing here runs the repository's code or sends a request. The analysers read files, and the secret
scanner is told never to try a credential it finds.
"""

import hashlib
import json
import os
import pathlib
import re
import subprocess
import sys
import tarfile

import common

REPO_DIR = "repo"
STATIC_FILE = "static.json"
FINDINGS_FILE = "code-findings.json"
SUMMARY_FILE = "summary.md"
REPORT_FILE = "code-review.md"
SEVERITIES = ("critical", "high", "medium", "low", "info")
VERDICTS = ("pass", "fail")
TOOL_SECONDS = 600
MAX_RESULTS = 300
MAX_SHOWN = 40
MAX_FILES = 20_000
MAX_UNPACKED_BYTES = 500_000_000
SECRET_SEVERITY = "high"
TOKEN = re.compile(r"[^\s\"'`=:,;()<>\[\]{}]+")
QUOTED = re.compile(r"\"([^\"\n]+)\"|'([^'\n]+)'")
TEXT_FIELDS = ("title", "why", "fix")

# INVARIANT: --no-verify keeps the secret scanner from trying a credential it finds against the
# service that issued it. A review reads the repository and uses nothing in it.
ANALYSERS = {
    "bandit": ["-m", "bandit", "--recursive", REPO_DIR, "--format", "json", "--quiet"],
    "detect-secrets": ["-m", "detect_secrets", "scan", "--all-files", "--no-verify", REPO_DIR],
}


def repo():
    return common.project() / REPO_DIR


def scanned_secrets_path():
    return pathlib.Path(os.environ.get("SEC_REDACTIONS", "/home/user/assessment/scanned-secrets.json"))


def hashed(text):
    return hashlib.sha1(text.encode()).hexdigest()


def candidates(text):
    """The strings of some text that the secret scanner may have found: each token, and each quoted string whole."""

    return [*TOKEN.findall(text), *(double or single for double, single in QUOTED.findall(text))]


def unpack(archive):
    """Unpacks a repository's archive into the project, leaving out links, devices and anything that would land outside it."""

    if repo().exists():
        raise common.Problem(f"{REPO_DIR}/ is already unpacked")

    try:
        with tarfile.open(common.project() / archive) as tar:
            members = [member for member in tar.getmembers() if member.isfile() or member.isdir()]

            if len(members) > MAX_FILES or sum(member.size for member in members) > MAX_UNPACKED_BYTES:
                raise common.Problem(f"The repository is too large to review: more than {MAX_FILES} files or {MAX_UNPACKED_BYTES} bytes")

            for member in members:
                member.name = "/".join(pathlib.PurePosixPath(member.name).parts[1:]) or "."

            tar.extractall(repo(), members=members, filter="data")
    except (OSError, tarfile.TarError) as error:
        raise common.Problem(f"The repository's archive couldn't be unpacked: {error}") from error

    return sum(1 for path in repo().rglob("*") if path.is_file())


def relative(name):
    path = pathlib.PurePosixPath(name)

    return str(path.relative_to(REPO_DIR)) if path.parts[:1] == (REPO_DIR,) else str(path)


def bandit_results(report):
    return [
        {
            "tool": "bandit",
            "rule": result["test_id"],
            "file": relative(result["filename"]),
            "line": result["line_number"],
            "severity": result["issue_severity"].lower(),
            "confidence": result["issue_confidence"].lower(),
            "message": result["issue_text"],
            "cwe": (result.get("issue_cwe") or {}).get("id"),
        }
        for result in report.get("results", [])
    ]


def secret_results(report):
    """Reads the secret scanner's report, which names where each possible secret is and holds only a hash of it."""

    return [
        {
            "tool": "detect-secrets",
            "rule": found["type"],
            "file": relative(name),
            "line": found["line_number"],
            "severity": SECRET_SEVERITY,
            "message": f"Possible {found['type']}",
            "hash": found["hashed_secret"],
        }
        for name, secrets in sorted(report.get("results", {}).items())
        for found in secrets
    ]


READERS = {"bandit": bandit_results, "detect-secrets": secret_results}


def scanned_secrets(static):
    """Reads each secret the scan found back from the line it was found on, by its hash, so the host can take it out of what the reviewer is shown."""

    found = set()

    for result in static["results"]:
        path = (repo() / result["file"]).resolve()

        if "hash" not in result or not path.is_relative_to(repo().resolve()) or not path.is_file():
            continue

        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
        line = lines[result["line"] - 1] if 1 <= result["line"] <= len(lines) else ""
        found.update(candidate for candidate in candidates(line) if hashed(candidate) == result["hash"])

    return sorted(found)


def analysed(tool):
    """Runs one analyser over the repository and returns its results, or why it gave none."""

    try:
        done = subprocess.run([sys.executable, *ANALYSERS[tool]], cwd=common.project(), capture_output=True, text=True, timeout=TOOL_SECONDS, check=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        return [], f"{type(error).__name__}: {error}"

    try:
        return READERS[tool](json.loads(done.stdout)), None
    except (ValueError, KeyError, TypeError, AttributeError):
        return [], (done.stderr.strip().splitlines() or ["it printed no report"])[-1]


def scan():
    """Runs every analyser and writes what they found, and which of them couldn't run, to static.json."""

    if not repo().is_dir():
        raise common.Problem(f"{REPO_DIR}/ doesn't exist yet. The repository is unpacked there before it is scanned")

    static = {"results": [], "unavailable": []}

    for tool in ANALYSERS:
        results, problem = analysed(tool)
        static["results"] += results[:MAX_RESULTS]

        if problem is not None:
            static["unavailable"].append({"tool": tool, "reason": problem})
        elif len(results) > MAX_RESULTS:
            static["unavailable"].append({"tool": tool, "reason": f"only the first {MAX_RESULTS} of its {len(results)} results were kept"})

    common.write_json(STATIC_FILE, static)

    # INVARIANT: the secrets are written outside the project, which nothing delivered is read from, and the
    # host takes each of them out of every tool result, so a reviewer that reads this file sees none of them.
    scanned_secrets_path().write_text(json.dumps(scanned_secrets(static)), encoding="utf-8")

    return static


def scan_summary(static):
    results = sorted(static["results"], key=lambda result: (SEVERITIES.index(result["severity"]), result["file"], result["line"]))
    lines = [f"{len(results)} result(s) from the static analysers, in {STATIC_FILE}. Each is a lead to read, not a finding."]
    lines += [f"- {result['severity']} {result['tool']} {result['rule']} {result['file']}:{result['line']} {result['message']}" for result in results[:MAX_SHOWN]]

    if len(results) > MAX_SHOWN:
        lines.append(f"- and {len(results) - MAX_SHOWN} more in {STATIC_FILE}")

    lines += [f"{missing['tool']} gave no complete result: {missing['reason']}" for missing in static["unavailable"]]

    return "\n".join(lines)


def findings():
    return common.read_json(FINDINGS_FILE, default=[])


def holds_scanned_secret(text):
    """Whether some text repeats a secret the scan found, which a finding must point at and never quote."""

    hashes = {result["hash"] for result in common.read_json(STATIC_FILE, default={"results": []})["results"] if "hash" in result}

    return any(hashed(candidate) in hashes for candidate in candidates(text))


def located(name, line):
    """Checks that a finding points at a line of a file in the repository, and returns the file's path within it."""

    path = (repo() / name).resolve()

    if not path.is_relative_to(repo().resolve()) or not path.is_file():
        raise common.Problem(f"{name} isn't a file in {REPO_DIR}/. Give the path from the repository's root")

    length = len(path.read_text(encoding="utf-8", errors="replace").splitlines())

    if not 1 <= line <= length:
        raise common.Problem(f"{name} has {length} line(s), so line {line} isn't one of them")

    return str(path.relative_to(repo().resolve()))


def add(arguments):
    """Records a finding of the review: where it is, why it is a weakness and how to fix it."""

    finding = {
        "id": None,
        "title": arguments.title.strip(),
        "severity": arguments.severity,
        "cwe": arguments.cwe,
        "file": located(arguments.file, arguments.line),
        "line": arguments.line,
        "why": arguments.why.strip(),
        "fix": arguments.fix.strip(),
    }

    for field in TEXT_FIELDS:
        if not finding[field]:
            raise common.Problem(f"--{field} is empty")

        if holds_scanned_secret(finding[field]):
            raise common.Problem(f"--{field} repeats a secret from the repository. Point at its file and line, and never quote it")

    kept = findings()
    finding["id"] = f"C-{1 + max([int(known['id'][2:]) for known in kept], default=0):03d}"
    common.write_json(FINDINGS_FILE, [*kept, finding])

    return finding


def drop(identifier):
    kept = findings()

    if all(finding["id"] != identifier for finding in kept):
        raise common.Problem(f"There is no finding {identifier}")

    common.write_json(FINDINGS_FILE, [finding for finding in kept if finding["id"] != identifier])


def review(identifier, verdict, note):
    """Records what the blind reviewer said of a finding, which decides whether the report counts it as confirmed."""

    kept = findings()

    if all(finding["id"] != identifier for finding in kept):
        raise common.Problem(f"There is no finding {identifier}")

    reviewed = [{**finding, "confirmed": verdict == "pass", "review": note} if finding["id"] == identifier else finding for finding in kept]
    common.write_json(FINDINGS_FILE, reviewed)


def sorted_findings():
    return sorted(findings(), key=lambda finding: (SEVERITIES.index(finding["severity"]), finding["id"]))


def problems():
    """Lists what keeps the review from being handed in."""

    found = []
    summary = common.project() / SUMMARY_FILE

    if not (common.project() / STATIC_FILE).exists():
        found.append(f"{STATIC_FILE} is missing. Run sec code scan")

    if not summary.exists() or not summary.read_text(encoding="utf-8").strip():
        found.append(f"{SUMMARY_FILE} is missing. Write what was reviewed, what wasn't and why, in a few sentences")
    elif holds_scanned_secret(summary.read_text(encoding="utf-8")):
        found.append(f"{SUMMARY_FILE} repeats a secret from the repository. Point at its file and line, and never quote it")

    for finding in findings():
        try:
            located(finding["file"], finding["line"])
        except common.Problem as problem:
            found.append(f"{finding['id']}: {problem}")

    return found


def finding_lines(finding):
    cwe = "" if finding["cwe"] is None else f", CWE-{finding['cwe']}"

    return [
        f"### {finding['id']}: {finding['title']}",
        "",
        f"- Severity: {finding['severity']}{cwe}",
        f"- Where: `{finding['file']}`, line {finding['line']}",
        "",
        finding["why"],
        "",
        f"**Fix:** {finding['fix']}",
        "",
    ]


def render(repository):
    """Renders the review's report from its findings, its summary and what the analysers couldn't do.

    A finding counts as found only once the blind reviewer confirmed it. The rest are listed apart, as not confirmed.
    """

    kept = sorted_findings()
    confirmed = [finding for finding in kept if finding.get("confirmed") is True]
    unconfirmed = [finding for finding in kept if finding.get("confirmed") is not True]
    static = common.read_json(STATIC_FILE, default={"results": [], "unavailable": []})
    summary = common.project() / SUMMARY_FILE
    lines = [f"# Code review of {repository}", ""]
    lines += [summary.read_text(encoding="utf-8").strip() if summary.exists() else "No summary was written.", ""]
    lines += ["## Findings", ""]

    if not confirmed:
        lines += ["No findings.", ""]

    for finding in confirmed:
        lines += finding_lines(finding)

    if unconfirmed:
        lines += ["## Not confirmed", ""]
        lines += ["A reviewer shown only each of these findings and the code it cites didn't confirm it, so it isn't counted above or sent for a fix.", ""]

    for finding in unconfirmed:
        lines += [*finding_lines(finding), f"**Reviewer:** {finding.get('review') or 'It was never reviewed.'}", ""]

    lines += ["## Static analysis", "", f"The analysers gave {len(static['results'])} result(s), which the review read as leads."]
    lines += [f"- {missing['tool']} gave no complete result: {missing['reason']}" for missing in static["unavailable"]]

    path = common.project() / REPORT_FILE
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")

    return path
