"""sec: the assessment's repeatable steps, each as one command.

    sec scope                          the origin under test, and what the proxy permits
    sec map [--start URL]              map the reachable endpoints, and the attached schema's, into map.json
    sec schema                         list the endpoints the attached API schema describes, sending nothing
    sec check [names...]               run the read-only checks into checks.json
    sec finding add ...                record a finding with the script that demonstrates it
    sec finding list|show|drop         see the findings, or reject one as a false positive
    sec repro [ID...]                  run the findings' scripts again
    sec replay --as ACCOUNT ...        compare one address across the two test accounts, and record what is exposed
    sec coverage [set CAT STATUS]      state which testing categories were covered
    sec report [--check]               render security-report.md and security-report.sarif
    sec traffic [--last N]             read the proxy's audit trail
    sec bundle --out FILE              keep the reported findings and their scripts for a later retest
    sec retest --bundle FILE           run a kept bundle's scripts again into retest.json
"""

import argparse
import json
import pathlib
import sys

import apischema
import checks
import codereview
import common
import coverage
import cvss
import findings
import gate
import mapper
import monitor
import report
import retest
import scanner
import twoaccounts

CHECK_NAMES = ("headers", "cookies", "cors", "tls", "content", "scan")
DEFAULT_CHECKS = ("headers", "cookies", "cors", "tls", "content")


def show_scope(policy, _):
    print(f"Origin under test: {policy['origin']}")
    print(f"Permitted methods: {', '.join(policy['methods'])}")
    print(f"Rate: {policy['requestsPerMinute']} requests a minute, {policy['writesPerMinute']} of them state-changing")
    print("Everything else is refused by the proxy and recorded in the audit trail.")


def build_map(policy, arguments):
    schema = apischema.read(policy)
    found = mapper.crawl(policy, arguments.start or f"{policy['origin']}/", arguments.max_pages)

    if schema:
        found = mapper.with_schema(found, schema)

    common.write_json(mapper.MAP_FILE, found)
    print(mapper.summary(found))
    print(f"Wrote {mapper.MAP_FILE}")


def show_schema(policy, arguments):
    schema = apischema.read(policy)

    if schema is None:
        raise common.Problem("No API schema was attached to this task")

    print(apischema.summary(schema))

    for endpoint in [] if arguments.summary else schema["endpoints"]:
        print(f"{endpoint['method']:7} {endpoint['url']}")


def run_checks(policy, arguments):
    names = list(DEFAULT_CHECKS) if not arguments.names or "all" in arguments.names else arguments.names
    unknown = [name for name in names if name not in CHECK_NAMES]

    if unknown:
        raise common.Problem(f"{', '.join(unknown)} isn't a check; the checks are {', '.join(CHECK_NAMES)}")

    found = checks.run(policy, [name for name in names if name != "scan"], arguments.url)

    if "scan" in names:
        found += scanner.run(policy)

    common.write_json(checks.CHECKS_FILE, {"checks": names, "observations": found})
    print(checks.summary(found))
    print(f"Wrote {checks.CHECKS_FILE}")


def add_finding(policy, arguments):
    fields = {name: getattr(arguments, name) for name in ("title", "category", "url", "severity", "cvss", "cwe", "summary", "evidence", "fix", "repro")}
    finding = findings.add(policy, {**fields, "steps": arguments.step or []})
    print(f"Recorded {finding['id']} ({finding['severity']}): its script exited 0 in {finding['lastRepro']['seconds']} seconds.")


def list_findings(_, arguments):
    print(findings.listing(findings.load()))


def show_finding(_, arguments):
    print(json.dumps(findings.find(findings.load(), arguments.id), indent=2))


def drop_finding(_, arguments):
    finding = findings.drop(arguments.id, arguments.reason)
    print(f"Rejected {finding['id']} as a false positive. The report will say so.")


def review_finding(_, arguments):
    finding = findings.review(arguments.id, arguments.verdict == "pass", arguments.note)
    print(f"{finding['id']} is {finding['status']}.")


def show_evidence(_, arguments):
    print(json.dumps(findings.evidence_for(findings.find(findings.load(), arguments.id))))


def rerun(_, arguments):
    results = findings.rerun(arguments.ids)

    if arguments.json:
        print(json.dumps({"results": results}))
    else:
        for result in results:
            print(f"{result['id']}  {'reproduced' if result['reproduced'] else 'DID NOT REPRODUCE (exit ' + str(result['exitCode']) + ')'}  {result['title']}")

    return 0 if all(result["reproduced"] for result in results) else 1


def replay_access(policy, arguments):
    code, said = twoaccounts.replay(policy, arguments)
    print(said)

    return 0 if code in (twoaccounts.EXPOSED, twoaccounts.HELD) else code


def show_coverage(_, arguments):
    if arguments.category:
        if not arguments.status or not arguments.note:
            raise common.Problem("Usage: sec coverage set CATEGORY STATUS --note \"what was tested, or why it wasn't\"")

        coverage.set_status(arguments.category, arguments.status, arguments.note)

    rows = coverage.load()

    if arguments.json:
        print(json.dumps({"rows": rows}))
    else:
        print(coverage.table(rows))


def render_report(policy, arguments):
    if arguments.check:
        blocking = report.problems(findings.load(), coverage.load())
        print("\n".join(f"- {line}" for line in blocking) or "The report can be rendered.")

        return 1 if blocking else 0

    count = report.render(policy, arguments.force)
    print(f"Wrote {report.REPORT_FILE} and {report.SARIF_FILE} with {count} findings.")


def read_gate(policy, arguments):
    reading = gate.read(policy)
    pathlib.Path(arguments.out).write_text(json.dumps(reading), encoding="utf-8")
    print(f"Ran {len(reading['reruns'])} scripts again: {sum(1 for rerun in reading['reruns'] if rerun['reproduced'])} still reproduce.")


def write_bundle(policy, arguments):
    kept = retest.bundle(policy)
    pathlib.Path(arguments.out).write_text(json.dumps(kept), encoding="utf-8")
    print(f"Kept {len(kept['findings'])} findings and their scripts in {arguments.out}.")


def run_retest(policy, arguments):
    outcome = retest.run(policy, retest.read_bundle(arguments.bundle))
    common.write_json(retest.RETEST_FILE, outcome)
    print(retest.summary(outcome))


def show_traffic(_, arguments):
    lines = common.audit_lines()

    if arguments.finding:
        last = findings.find(findings.load(), arguments.finding)["lastRepro"]
        lines = lines[last["auditFrom"]:last["auditTo"]]

    if arguments.refused:
        lines = [line for line in lines if line["decision"] == "refused"]

    for line in lines[-arguments.last:]:
        outcome = line["status"] or line["reason"] or line["error"]
        print(f"{line['n']:>6}  {line['at']}  {line['decision']:<9}  {outcome!s:<8}  {line['method']:<7}  {line['url']}")


def watch_surface(policy, arguments):
    result = monitor.watch(policy, arguments.previous)
    print(monitor.report(result))
    print(f"Wrote {monitor.SNAPSHOT_FILE}, {monitor.CHANGES_FILE} and {monitor.REPORT_FILE}")


def review_code(_, arguments):
    """Runs one step of a code review, which works on an unpacked repository and needs no website, policy or network."""

    if arguments.action == "unpack":
        if not arguments.archive:
            raise common.Problem("sec code unpack needs --archive")

        print(f"Unpacked {codereview.unpack(arguments.archive)} file(s) into {codereview.REPO_DIR}/.")
    elif arguments.action == "scan":
        print(codereview.scan_summary(codereview.scan()))
    elif arguments.action == "add":
        finding = codereview.add(arguments)
        print(f"Recorded {finding['id']}: {finding['title']} ({finding['file']}:{finding['line']}).")
    elif arguments.action == "list":
        for finding in codereview.sorted_findings():
            print(f"{finding['id']} {finding['severity']} {finding['file']}:{finding['line']} {finding['title']}")
    elif arguments.action == "drop":
        codereview.drop(arguments.id)
        print(f"Dropped {arguments.id}.")
    elif arguments.action == "review":
        if arguments.verdict is None:
            raise common.Problem("sec code review needs a finding and pass or fail")

        codereview.review(arguments.id, arguments.verdict, arguments.note)
        print(f"Recorded the review of {arguments.id}: {arguments.verdict}.")
    else:
        problems = codereview.problems()

        for problem in problems:
            print(f"- {problem}")

        if problems and arguments.check:
            return 1

        print(f"Wrote {codereview.render(arguments.repository).name} with {len(codereview.findings())} finding(s).")

    return 0


def parser():
    root = argparse.ArgumentParser(prog="sec", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    root.set_defaults(offline=False)
    commands = root.add_subparsers(dest="command", required=True)

    commands.add_parser("scope").set_defaults(run=show_scope)

    mapping = commands.add_parser("map")
    mapping.add_argument("--start")
    mapping.add_argument("--max-pages", type=int, default=mapper.DEFAULT_MAX_PAGES)
    mapping.set_defaults(run=build_map)

    describing = commands.add_parser("schema")
    describing.add_argument("--summary", action="store_true")
    describing.set_defaults(run=show_schema)

    checking = commands.add_parser("check")
    checking.add_argument("names", nargs="*")
    checking.add_argument("--url")
    checking.set_defaults(run=run_checks)

    finding = commands.add_parser("finding").add_subparsers(dest="action", required=True)
    adding = finding.add_parser("add")

    for name in ("title", "category", "url", "summary", "evidence", "fix", "repro"):
        adding.add_argument(f"--{name}", required=True)

    adding.add_argument("--severity", choices=cvss.SEVERITIES)
    adding.add_argument("--cvss")
    adding.add_argument("--cwe", type=int)
    adding.add_argument("--step", action="append")
    adding.set_defaults(run=add_finding)
    finding.add_parser("list").set_defaults(run=list_findings)
    showing = finding.add_parser("show")
    showing.add_argument("id")
    showing.set_defaults(run=show_finding)
    dropping = finding.add_parser("drop")
    dropping.add_argument("id")
    dropping.add_argument("--reason", required=True)
    dropping.set_defaults(run=drop_finding)
    reviewing = finding.add_parser("review")
    reviewing.add_argument("id")
    reviewing.add_argument("verdict", choices=("pass", "fail"))
    reviewing.add_argument("--note", required=True)
    reviewing.set_defaults(run=review_finding)
    evidence = finding.add_parser("evidence")
    evidence.add_argument("id")
    evidence.set_defaults(run=show_evidence)

    repeating = commands.add_parser("repro")
    repeating.add_argument("ids", nargs="*")
    repeating.add_argument("--json", action="store_true")
    repeating.set_defaults(run=rerun)

    replaying = commands.add_parser("replay")
    replaying.add_argument("--as", required=True, choices=("first", "second"))
    replaying.add_argument("--owner", default="first", choices=("first", "second"))
    replaying.add_argument("--url", required=True)
    replaying.add_argument("--marker", required=True)
    replaying.add_argument("--signin", required=True)
    replaying.add_argument("--title")
    replaying.add_argument("--fix")
    replaying.add_argument("--severity", choices=cvss.SEVERITIES)
    replaying.add_argument("--cvss")
    replaying.set_defaults(run=replay_access)

    covering = commands.add_parser("coverage")
    covering.add_argument("action", nargs="?", choices=("set",))
    covering.add_argument("category", nargs="?")
    covering.add_argument("status", nargs="?")
    covering.add_argument("--note")
    covering.add_argument("--json", action="store_true")
    covering.set_defaults(run=show_coverage)

    reporting = commands.add_parser("report")
    reporting.add_argument("--check", action="store_true")
    reporting.add_argument("--force", action="store_true")
    reporting.set_defaults(run=render_report)

    gating = commands.add_parser("gate")
    gating.add_argument("--out", required=True)
    gating.set_defaults(run=read_gate)

    bundling = commands.add_parser("bundle")
    bundling.add_argument("--out", required=True)
    bundling.set_defaults(run=write_bundle)

    retesting = commands.add_parser("retest")
    retesting.add_argument("--bundle", required=True)
    retesting.set_defaults(run=run_retest)

    watching = commands.add_parser("monitor")
    watching.add_argument("--previous")
    watching.set_defaults(run=watch_surface)

    reviewing = commands.add_parser("code")
    reviewing.add_argument("action", choices=("unpack", "scan", "add", "list", "drop", "review", "report"))
    reviewing.add_argument("id", nargs="?")
    reviewing.add_argument("verdict", nargs="?", choices=codereview.VERDICTS)
    reviewing.add_argument("--note", default="")
    reviewing.add_argument("--archive")
    reviewing.add_argument("--repository", default="the repository")
    reviewing.add_argument("--title", default="")
    reviewing.add_argument("--severity", choices=codereview.SEVERITIES, default="medium")
    reviewing.add_argument("--cwe", type=int)
    reviewing.add_argument("--file", default="")
    reviewing.add_argument("--line", type=int, default=1)
    reviewing.add_argument("--why", default="")
    reviewing.add_argument("--fix", default="")
    reviewing.add_argument("--check", action="store_true")
    reviewing.set_defaults(run=review_code, offline=True)

    traffic = commands.add_parser("traffic")
    traffic.add_argument("--last", type=int, default=40)
    traffic.add_argument("--refused", action="store_true")
    traffic.add_argument("--finding")
    traffic.set_defaults(run=show_traffic)

    return root


def run(arguments=None):
    parsed = parser().parse_args(arguments)

    return parsed.run(None if parsed.offline else common.load_policy(), parsed)


if __name__ == "__main__":
    common.main(run)
