"""Records findings, each with the script that re-demonstrates it, and runs those scripts again on demand.

A finding is recorded only when its script exits zero, which a script does only while the weakness
is still there. Nothing is a finding because someone says so: it has to be shown, and shown again
before the report is delivered.
"""

import os
import pathlib
import re
import shutil
import subprocess
import sys
import time
from datetime import datetime, timezone

import common
import coverage
import cvss
import policy as rules

FINDINGS_FILE = "findings.json"
REPRO_DIR = "repro"
REPRO_SECONDS = 120
MAX_OUTPUT_CHARS = 4000
MIN_REASON_CHARS = 20
INTERPRETERS = {".py": [sys.executable], ".sh": ["sh"]}
TEXT_FIELDS = ("title", "summary", "evidence", "fix")
MAX_SCRIPT_CHARS = 6000
MAX_EVIDENCE_REQUESTS = 40
ACTIVE = ("recorded", "confirmed")
STATUSES = (*ACTIVE, "unreproduced", "rejected")
LIBRARY = str(pathlib.Path(__file__).resolve().parent)
REQUIRED = {"id": str, "title": str, "category": str, "severity": str, "url": str, "summary": str, "steps": list, "evidence": str, "fix": str, "repro": str, "status": str, "lastRepro": dict}


def well_formed(finding):
    """Whether a finding still has everything `sec finding add` recorded, which a hand edit can break."""

    return (
        isinstance(finding, dict)
        and all(isinstance(finding.get(name), kind) for name, kind in REQUIRED.items())
        and finding["status"] in STATUSES
        and finding["severity"] in cvss.SEVERITIES
        and re.fullmatch(r"F-\d{3,}", finding["id"]) is not None
        and re.fullmatch(rf"{REPRO_DIR}/F-\d{{3,}}\.(py|sh)", finding["repro"]) is not None
        and all(name in finding["lastRepro"] for name in ("at", "exitCode", "output", "auditFrom", "auditTo"))
    )


def load():
    data = common.read_json(FINDINGS_FILE, default={"findings": []})

    if not isinstance(data, dict) or not isinstance(data.get("findings"), list) or not all(well_formed(finding) for finding in data["findings"]):
        raise common.Problem(f"{FINDINGS_FILE} was edited by hand and no longer reads as findings. Record findings with `sec finding add` and reject them with `sec finding drop`, never by editing the file")

    for finding in data["findings"]:
        for name in ("cvss", "cwe", "review", "rejection"):
            finding.setdefault(name, None)

    return data


def save(data):
    common.write_json(FINDINGS_FILE, data)


def find(data, identifier):
    for finding in data["findings"]:
        if finding["id"].lower() == identifier.lower():
            return finding

    raise common.Problem(f"There is no finding {identifier}")


def next_id(data):
    return f"F-{max([int(finding['id'][2:]) for finding in data['findings']], default=0) + 1:03d}"


def holds_secret(text):
    """Whether text holds a test account's password, which no deliverable may."""

    return any(password in text for password in common.passwords())


def script_environment():
    """The environment a script runs in, in which `import assess` finds this library wherever the script is kept."""

    path = os.pathsep.join(filter(None, [LIBRARY, os.environ.get("PYTHONPATH")]))

    return {**os.environ, "PYTHONPATH": path}


def run_script(path):
    """Runs one re-demonstration script and returns how it went, with the lines of the audit trail it made."""

    interpreter = INTERPRETERS.get(path.suffix)

    if interpreter is None:
        raise common.Problem(f"A re-demonstration script is a .py or a .sh file, and {path.name} is neither")

    first = common.audit_length()
    started = time.monotonic()

    try:
        ran = subprocess.run(
            [*interpreter, str(path.resolve())], cwd=common.project(), env=script_environment(), capture_output=True, text=True, timeout=REPRO_SECONDS
        )
        exit_code, output = ran.returncode, ran.stdout + ran.stderr
    except subprocess.TimeoutExpired:
        exit_code, output = 124, f"The script didn't finish within {REPRO_SECONDS} seconds"

    return {
        "at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "exitCode": exit_code,
        "output": output[-MAX_OUTPUT_CHARS:],
        "seconds": round(time.monotonic() - started, 1),
        "auditFrom": first,
        "auditTo": common.audit_length(),
    }


def checked_script(path):
    """A script that may be recorded: one inside the project that doesn't write the account's password down."""

    project = common.project().resolve()
    script = (common.project() / path).resolve()

    if not script.is_file() or project not in script.parents:
        raise common.Problem(f"{path} isn't a file in the project")

    if script.suffix not in INTERPRETERS:
        raise common.Problem("A re-demonstration script is a .py or a .sh file")

    if holds_secret(script.read_text(encoding="utf-8", errors="replace")):
        raise common.Problem("The script holds the test account's password. Read it from the file named by SEC_ACCOUNT instead")

    return script


def scored(severity, vector):
    """A finding's severity: derived from its CVSS vector when it has one, and stated otherwise."""

    if vector:
        try:
            score = cvss.base_score(vector)
        except ValueError as error:
            raise common.Problem(str(error)) from error

        return cvss.severity(score), {"vector": vector, "score": score}

    if severity not in cvss.SEVERITIES:
        raise common.Problem(f"Give --cvss, or a --severity that is one of {', '.join(cvss.SEVERITIES)}")

    return severity, None


def add(policy, fields):
    """Records a finding once its script has demonstrated it.

    The script is copied into the project's `repro` directory and run. The finding is recorded only
    when the script exits zero.
    """

    for name in TEXT_FIELDS:
        if len((fields.get(name) or "").strip()) < 8:
            raise common.Problem(f"Give the finding's {name}")

    if not fields.get("steps"):
        raise common.Problem("Give at least one --step to reproduce the finding")

    if not rules.url_in_scope(policy, fields["url"]):
        raise common.Problem(f"{fields['url']} is outside the scope of this test, so it can't be a finding of it")

    if holds_secret(" ".join([*(fields[name] for name in TEXT_FIELDS), *fields["steps"], fields["url"]])):
        raise common.Problem("The finding holds the test account's password. Describe the account without it")

    severity, score = scored(fields.get("severity"), fields.get("cvss"))
    category = coverage.category_id(fields["category"])
    script = checked_script(fields["repro"])
    data = load()
    identifier = next_id(data)
    kept = common.project() / REPRO_DIR / f"{identifier}{script.suffix}"
    kept.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(script, kept)
    result = run_script(kept)

    if result["exitCode"] != 0:
        kept.unlink()
        raise common.Problem(
            f"The script exited {result['exitCode']}, so the finding isn't demonstrated and wasn't recorded. "
            f"A script exits 0 only while the weakness is still there.\n{result['output']}"
        )

    finding = {
        "id": identifier,
        "title": fields["title"].strip(),
        "category": category,
        "severity": severity,
        "cvss": score,
        "cwe": fields.get("cwe"),
        "url": fields["url"],
        "summary": fields["summary"].strip(),
        "steps": [step.strip() for step in fields["steps"]],
        "evidence": fields["evidence"].strip(),
        "fix": fields["fix"].strip(),
        "repro": f"{REPRO_DIR}/{kept.name}",
        "status": "recorded",
        "lastRepro": result,
        "review": None,
        "rejection": None,
    }
    data["target"] = policy["origin"]
    data["findings"].append(finding)
    save(data)

    return finding


def rerun(identifiers=None):
    """Runs the scripts of the findings still standing again, and marks each confirmed or unreproduced."""

    data = load()
    chosen = [find(data, identifier) for identifier in identifiers] if identifiers else data["findings"]
    results = []

    for finding in chosen:
        if finding["status"] == "rejected":
            continue

        result = run_script(common.project() / finding["repro"])
        finding["lastRepro"] = result
        finding["status"] = "confirmed" if result["exitCode"] == 0 else "unreproduced"
        results.append({"id": finding["id"], "title": finding["title"], "reproduced": result["exitCode"] == 0, **result})

    save(data)

    return results


def drop(identifier, reason):
    """Rejects a finding as a false positive, keeping it and the reason so the report can say so."""

    if len(reason.strip()) < MIN_REASON_CHARS:
        raise common.Problem("Say in a sentence why the finding is a false positive")

    data = load()
    finding = find(data, identifier)
    finding.update(status="rejected", rejection=reason.strip())
    save(data)

    return finding


def review(identifier, passed, note):
    """Records the blind reviewer's verdict on a finding. A finding the reviewer doesn't confirm is rejected."""

    data = load()
    finding = find(data, identifier)
    finding["review"] = {"pass": passed, "note": note.strip()}

    if not passed:
        finding.update(status="rejected", rejection=f"The reviewer didn't confirm it: {note.strip()}")

    save(data)

    return finding


def standing(data):
    return [finding for finding in data["findings"] if finding["status"] in ACTIVE]


def evidence_for(finding):
    """Everything the blind reviewer sees of a finding: its claim, its script, the script's output and the requests it made."""

    last = finding["lastRepro"]
    script = (common.project() / finding["repro"]).read_text(encoding="utf-8", errors="replace")
    claim = {name: finding[name] for name in ("id", "title", "category", "severity", "url", "summary", "steps", "evidence")}
    requests = common.audit_lines(last["auditFrom"], last["auditTo"])

    return {
        "finding": claim,
        "script": script[:MAX_SCRIPT_CHARS],
        "exitCode": last["exitCode"],
        "output": last["output"],
        "requestCount": len(requests),
        "requests": requests[-MAX_EVIDENCE_REQUESTS:],
    }


def listing(data):
    if not data["findings"]:
        return "No findings are recorded."

    return "\n".join(f"{finding['id']}  {finding['status']:<12}  {finding['severity']:<13}  {finding['category']}  {finding['title']}" for finding in data["findings"])
