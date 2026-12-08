"""Runs OWASP ZAP's passive scanner over the pages already mapped.

ZAP is given a plan with four kinds of job and no others: it fetches each mapped page once with a
GET, lets its passive rules read the answers, and writes what they noticed. It never spiders, never
submits a form and never runs an active scan, which is what sends input meant to break things.
"""

import json
import os
import pathlib
import subprocess
import tempfile

import common
import mapper

ZAP = pathlib.Path(os.environ.get("ZAP_HOME", "/opt/zap")) / "zap.sh"
PROXY_HOST, PROXY_PORT = "127.0.0.1", 8080
SCAN_SECONDS = 900
MAX_SCANNED_PAGES = 60
# INVARIANT: these are the only kinds of job a plan may hold. None of them sends anything but a GET.
PASSIVE_JOBS = ("passiveScan-config", "requestor", "passiveScan-wait", "report")
RISKS = {"0": "informational", "1": "low", "2": "medium", "3": "high"}


def plan(policy, urls, report_directory):
    """The automation plan for one passive scan, written as JSON, which ZAP reads as YAML."""

    scope = policy["origin"].replace(".", "\\.") + "/.*"

    return {
        "env": {
            "contexts": [{"name": "target", "urls": [policy["origin"]], "includePaths": [scope]}],
            "parameters": {"failOnError": True, "progressToStdout": False},
        },
        "jobs": [
            {"type": "passiveScan-config", "parameters": {"scanOnlyInScope": True, "maxAlertsPerRule": 10}},
            {"type": "requestor", "requests": [{"url": url, "method": "GET"} for url in urls]},
            {"type": "passiveScan-wait", "parameters": {"maxDuration": 5}},
            {"type": "report", "parameters": {"template": "traditional-json", "reportDir": str(report_directory), "reportFile": "zap-report.json"}},
        ],
    }


def command(plan_file, home):
    return [
        str(ZAP), "-cmd", "-autorun", str(plan_file), "-dir", str(home),
        "-config", "network.connection.httpProxy.enabled=true",
        "-config", f"network.connection.httpProxy.host={PROXY_HOST}",
        "-config", f"network.connection.httpProxy.port={PROXY_PORT}",
    ]


def observations(report):
    """ZAP's alerts as observations to verify, each with the first place it was seen."""

    found = []

    for site in report.get("site", []):
        for alert in site.get("alerts", []):
            instances = alert.get("instances") or [{}]

            found.append({
                "check": "scan",
                "id": f"zap-{alert.get('pluginid')}",
                "title": alert.get("name") or alert.get("alert") or "ZAP alert",
                "severity": RISKS.get(str(alert.get("riskcode")), "informational"),
                "category": "WSTG-CONF",
                "url": instances[0].get("uri") or site.get("@name", ""),
                "detail": f"ZAP passive rule {alert.get('pluginid')}, CWE-{alert.get('cweid')}, seen {alert.get('count')} times.",
                "evidence": (instances[0].get("evidence") or "")[:300],
                "urls": [instance.get("uri") for instance in instances if instance.get("uri")],
            })

    return found


def run(policy):
    """Scans the mapped pages passively and returns ZAP's observations."""

    if not ZAP.exists():
        raise common.Problem(f"ZAP isn't installed at {ZAP}, so the scanner's checks weren't run. Say so in the coverage ledger")

    mapped = common.read_json(mapper.MAP_FILE)
    urls = [page["url"] for page in mapped["pages"] if page["status"] == 200][:MAX_SCANNED_PAGES]

    if not urls:
        raise common.Problem("Nothing is mapped yet. Run `sec map` first")

    with tempfile.TemporaryDirectory() as folder:
        folder = pathlib.Path(folder)
        plan_file = folder / "plan.yaml"
        built = plan(policy, urls, folder)

        if {job["type"] for job in built["jobs"]} - set(PASSIVE_JOBS):
            raise common.Problem("The scan's plan holds a job that isn't passive, so it wasn't run")

        plan_file.write_text(json.dumps(built, indent=2), encoding="utf-8")

        try:
            ran = subprocess.run(command(plan_file, folder / "home"), capture_output=True, text=True, timeout=SCAN_SECONDS)
        except subprocess.TimeoutExpired as error:
            raise common.Problem(f"ZAP didn't finish within {SCAN_SECONDS} seconds") from error

        report = folder / "zap-report.json"

        if not report.exists():
            raise common.Problem(f"ZAP wrote no report (exit {ran.returncode}): {(ran.stdout + ran.stderr)[-1500:]}")

        return observations(json.loads(report.read_text(encoding="utf-8")))
