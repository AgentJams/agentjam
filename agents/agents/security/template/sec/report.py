"""Renders the report from what was recorded: findings.json and the coverage ledger.

The report is never written by hand. It is markdown for the owner to read, and SARIF for the tools
that track findings, and both hold only the findings that are still standing.
"""

import pathlib

import common
import coverage
import cvss
import findings

REPORT_FILE = "security-report.md"
SARIF_FILE = "security-report.sarif"
SUMMARY_FILE = "summary.md"
MIN_SUMMARY_CHARS = 80
SCRIPT_LANGUAGES = {".py": "python", ".sh": "sh"}
SARIF_LEVELS = {"critical": "error", "high": "error", "medium": "warning", "low": "note", "informational": "note"}
SARIF_SCORES = {"critical": 9.5, "high": 8.0, "medium": 5.5, "low": 2.5, "informational": 0.0}
NOT_STATED = "not stated"
NOT_STATED_NOTE = "The assessment ended before saying whether this was tested, so treat it as not covered."
CUT_SHORT = "This assessment was stopped before it was finished, so the report is delivered as it stood and is incomplete."
NO_SUMMARY = "No summary was written before the assessment was stopped."
NAMES = {category["id"]: category["name"] for category in coverage.CATEGORIES}


def read_summary():
    path = common.project() / SUMMARY_FILE

    return path.read_text(encoding="utf-8").strip() if path.exists() else ""


def writing_problems(data, rows):
    """What is wrong with what was written for the report, each as one line saying what to do."""

    found = []
    summary = read_summary()

    if len(summary) < MIN_SUMMARY_CHARS:
        found.append(f"Write {SUMMARY_FILE}: a short paragraph on what was tested, how the website held up, and what couldn't be tested.")

    for finding in findings.standing(data):
        if not (common.project() / finding["repro"]).is_file():
            found.append(f"{finding['id']} has lost its script {finding['repro']}. Record it again or drop it.")

    texts = [summary, *(str(finding) for finding in data["findings"]), *(row["note"] for row in rows)]

    if any(findings.holds_secret(text) for text in texts):
        found.append("The test account's password is written in a finding, the summary or the coverage notes. Take it out.")

    return found


def problems(data, rows):
    """Everything that keeps the report from being rendered, each as one line saying what to do."""

    missing = coverage.unset(rows)

    return [*writing_problems(data, rows), *([f"State the coverage of {', '.join(missing)} with `sec coverage set`."] if missing else [])]


def sorted_findings(data):
    order = {name: rank for rank, name in enumerate(reversed(cvss.SEVERITIES))}

    return sorted(findings.standing(data), key=lambda finding: (order[finding["severity"]], finding["id"]))


def counts(standing):
    tally = [(name, sum(1 for finding in standing if finding["severity"] == name)) for name in reversed(cvss.SEVERITIES)]

    return ", ".join(f"{count} {name}" for name, count in tally if count)


def script_of(finding):
    path = common.project() / finding["repro"]

    return path.read_text(encoding="utf-8", errors="replace") if path.is_file() else "# The script is missing."


def finding_section(finding):
    score = f", CVSS {finding['cvss']['score']}" if finding["cvss"] else ""
    last = finding["lastRepro"]
    lines = [
        f"### {finding['id']}: {finding['title']} ({finding['severity']}{score})",
        "",
        f"- Category: {finding['category']} ({NAMES[finding['category']]})",
        f"- Affected URL: {finding['url']}",
    ]

    if finding["cvss"]:
        lines.append(f"- CVSS vector: {finding['cvss']['vector']}")

    if finding["cwe"]:
        lines.append(f"- CWE: CWE-{finding['cwe']}")

    lines += ["", finding["summary"], "", "**Steps to reproduce**", ""]
    lines += [f"{number}. {step}" for number, step in enumerate(finding["steps"], 1)]
    lines += ["", "**Evidence**", "", finding["evidence"], "", "**Suggested fix**", "", finding["fix"], ""]
    lines.append(f"**Re-demonstration**: `{finding['repro']}` exited {last['exitCode']} at {last['at']}, so the weakness was still present then.")
    lines += ["", "````" + SCRIPT_LANGUAGES[pathlib.PurePosixPath(finding["repro"]).suffix], script_of(finding).rstrip(), "````"]

    if finding["review"]:
        lines.append(f"An independent review of the script's output confirmed it: {finding['review']['note']}")

    return "\n".join(lines)


def coverage_section(rows):
    """The coverage ledger as a table, under one sentence naming every category that wasn't fully covered."""

    shown = [{**row, "status": NOT_STATED, "note": NOT_STATED_NOTE} if row["status"] == coverage.UNSET else row for row in rows]
    lines = ["| Category | Status | What was tested, or why it wasn't |", "| --- | --- | --- |"]
    lines += [f"| {row['id']} {row['name']} | {row['status']} | {row['note'].replace('|', '/')} |" for row in shown]
    missed = [f"{row['id']} ({row['name']})" for row in shown if row["status"] in ("not-covered", "partial", NOT_STATED)]
    plain = f"Not fully covered: {', '.join(missed)}." if missed else "Every category was covered or doesn't apply to this website."

    return "\n".join([plain, "", *lines])


def unconfirmed_section(data):
    dropped = [finding for finding in data["findings"] if finding["status"] not in findings.ACTIVE]

    if not dropped:
        return []

    lines = ["## Not confirmed", "", "These were looked into and are not findings of this report."]

    for finding in dropped:
        reason = finding["rejection"] or "Its script no longer reproduced it when the report was made."
        lines.append(f"- {finding['id']}: {finding['title']}. {reason}")

    return ["", *lines]


def traffic_line():
    lines = common.audit_lines()
    refused = sum(1 for line in lines if line["decision"] == "refused")

    return f"The sandbox's proxy recorded {len(lines)} requests, {refused} of which it refused. Every one is in traffic.jsonl."


def markdown(policy, data, rows, forced=False):
    """The report as markdown, in the order an owner reads it: summary, findings, coverage, and how it was tested."""

    standing = sorted_findings(data)
    headline = f"{len(standing)} findings: {counts(standing)}." if standing else "No findings."
    sections = [
        f"# Security assessment of {policy['origin']}",
        "",
        "## Summary",
        "",
        *([CUT_SHORT, ""] if forced else []),
        headline,
        "",
        read_summary() or NO_SUMMARY,
        "",
        "## Findings",
        "",
        "\n\n".join(finding_section(finding) for finding in standing) if standing else "No findings",
        "",
        "## Coverage",
        "",
        coverage_section(rows),
        *unconfirmed_section(data),
        "",
        "## Scope and method",
        "",
        f"- Only {policy['origin']} was tested. Requests to any other origin were refused by the sandbox's proxy and its network.",
        f"- Permitted methods: {', '.join(policy['methods'])}. Requests were held to {policy['requestsPerMinute']} a minute, and state-changing ones to {policy['writesPerMinute']}.",
        f"- {traffic_line()}",
        "- Each finding was re-demonstrated by its script immediately before this report was made.",
    ]

    return "\n".join(sections) + "\n"


def sarif(policy, data):
    """The standing findings as SARIF 2.1.0, with the score code-scanning tools sort by."""

    standing = sorted_findings(data)

    def score(finding):
        return finding["cvss"]["score"] if finding["cvss"] else SARIF_SCORES[finding["severity"]]

    def tags(finding):
        return ["security", finding["category"], *([f"external/cwe/cwe-{finding['cwe']}"] if finding["cwe"] else [])]

    rules = [
        {
            "id": finding["id"],
            "name": finding["title"],
            "shortDescription": {"text": finding["title"]},
            "fullDescription": {"text": finding["summary"]},
            "help": {"text": finding["fix"]},
            "defaultConfiguration": {"level": SARIF_LEVELS[finding["severity"]]},
            "properties": {"security-severity": f"{score(finding):.1f}", "tags": tags(finding)},
        }
        for finding in standing
    ]
    results = [
        {
            "ruleId": finding["id"],
            "ruleIndex": index,
            "level": SARIF_LEVELS[finding["severity"]],
            "message": {"text": finding["summary"]},
            "locations": [{"physicalLocation": {"artifactLocation": {"uri": finding["url"]}}}],
            "properties": {
                "severity": finding["severity"],
                "category": finding["category"],
                "cvssVector": finding["cvss"]["vector"] if finding["cvss"] else None,
                "reproduction": finding["repro"],
            },
        }
        for index, finding in enumerate(standing)
    ]

    return {
        "$schema": "https://json.schemastore.org/sarif-2.1.0.json",
        "version": "2.1.0",
        "runs": [
            {
                "tool": {"driver": {"name": "agentjam-security", "rules": rules}},
                "results": results,
                "properties": {"target": policy["origin"]},
            }
        ],
    }


def render(policy, forced=False):
    """Writes the report's two files, refusing while anything keeps it from being complete.

    A forced report is written whatever is missing, and says in its summary and its coverage what is.
    """

    data, rows = findings.load(), coverage.load()
    blocking = problems(data, rows)

    if blocking and not forced:
        raise common.Problem("The report can't be rendered yet:\n" + "\n".join(f"- {line}" for line in blocking))

    findings.save(data)
    (common.project() / REPORT_FILE).write_text(markdown(policy, data, rows, forced and bool(blocking)), encoding="utf-8")
    common.write_json(SARIF_FILE, sarif(policy, data))

    return len(findings.standing(data))
