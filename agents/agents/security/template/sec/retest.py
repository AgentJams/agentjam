"""A finished test's findings, kept so each can be shown again later without the model that found it.

`bundle` gathers what a retest needs out of a finished project: every reported finding with the
text of its script, the origin that was tested, and the map. `run` puts a bundle's scripts back and
runs each one again, which is all a retest is: nothing in it decides what to request.
"""

import json
import pathlib
from datetime import datetime, timezone

import common
import findings
import mapper
import report

BUNDLE_VERSION = 1
BUNDLE_FILE = "retest-bundle.json"
RETEST_FILE = "retest.json"
KEPT = ("id", "title", "category", "severity", "url", "summary", "fix", "repro")
SHOWN = ("id", "title", "category", "severity", "url", "fix")


def bundle(policy):
    """Gathers every finding the report holds, with its script's text, and the scope and map they belong to."""

    data = findings.load()

    return {
        "version": BUNDLE_VERSION,
        "origin": policy["origin"],
        "findings": [{**{name: finding[name] for name in KEPT}, "script": report.script_of(finding)} for finding in report.sorted_findings(data)],
        "map": common.read_json(mapper.MAP_FILE, {}),
    }


def script_path(finding):
    """Where a bundled script is put back, which is only ever a .py or .sh file inside the project."""

    project = common.project().resolve()
    path = (project / str(finding["repro"])).resolve()

    if project not in path.parents or path.suffix not in findings.INTERPRETERS:
        raise common.Problem(f"{finding['id']}'s script isn't a .py or .sh file inside the project, so nothing was run")

    return path


def checked(policy, kept):
    """A bundle this sandbox may run: one of this version, taken from a test of the origin the sandbox is held to."""

    if not isinstance(kept, dict) or kept.get("version") != BUNDLE_VERSION or not isinstance(kept.get("findings"), list):
        raise common.Problem("The file isn't a retest bundle this version of sec reads")

    if kept.get("origin") != policy["origin"]:
        raise common.Problem(f"The bundle is of a test of {kept.get('origin')}, and this sandbox is held to {policy['origin']}, so nothing was run")

    for finding in kept["findings"]:
        if not isinstance(finding, dict) or not all(isinstance(finding.get(name), str) for name in (*KEPT, "script")):
            raise common.Problem("A finding in the bundle is missing its fields or its script, so nothing was run")

        script_path(finding)

    return kept


def restored(finding):
    path = script_path(finding)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(finding["script"], encoding="utf-8")

    return path


def run(policy, kept):
    """Runs each finding's script again and returns which findings still reproduce.

    Every script is checked and put back before the first one runs, so a bundle that can't be run in
    full sends nothing.
    """

    kept = checked(policy, kept)
    paths = [restored(finding) for finding in kept["findings"]]

    if kept.get("map"):
        common.write_json(mapper.MAP_FILE, kept["map"])

    results = []

    for finding, path in zip(kept["findings"], paths):
        result = findings.run_script(path)
        results.append({**{name: finding[name] for name in SHOWN}, "reproduced": result["exitCode"] == 0, **result})

    return {
        "version": BUNDLE_VERSION,
        "origin": policy["origin"],
        "retestedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "results": results,
    }


def summary(retest):
    still = sum(1 for result in retest["results"] if result["reproduced"])
    lines = [f"{result['id']}  {'still reproduces' if result['reproduced'] else 'no longer reproduces (exit ' + str(result['exitCode']) + ')'}  {result['title']}" for result in retest["results"]]

    return "\n".join([*lines, f"{still} of {len(retest['results'])} findings still reproduce."])


def read_bundle(path):
    try:
        return json.loads(pathlib.Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise common.Problem(f"The bundle can't be read: {error}") from error
