"""What the host checks before it delivers a report, read in one go so the model has no step in between.

Every finding's script is run again first, so the evidence the reviewer is shown is from now, and
the requests listed beside it are the ones the proxy logged while the script ran.
"""

import coverage
import findings
import report


def read(policy):
    """Runs every script again and returns what the finish gate needs to decide."""

    reruns = findings.rerun()
    data = findings.load()
    rows = coverage.load()

    return {
        "origin": policy["origin"],
        "reruns": [{name: rerun[name] for name in ("id", "title", "reproduced", "exitCode")} for rerun in reruns],
        "evidence": [findings.evidence_for(finding) for finding in findings.standing(data)],
        "coverage": rows,
        "problems": report.writing_problems(data, rows),
    }
