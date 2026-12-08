"""Watches a website's attack surface: maps it, runs the header, TLS and cookie checks, and says what changed since the last time.

Everything here reads. The map is built with GET requests, the checks with one GET a page and a
handshake the proxy makes, as in a test, and nothing is submitted.
"""

import checks
import common
import mapper

SNAPSHOT_VERSION = 1
SNAPSHOT_FILE = "surface-snapshot.json"
CHANGES_FILE = "surface-changes.json"
REPORT_FILE = "surface-changes.md"
CHECK_NAMES = ("headers", "tls", "cookies")
AREAS = {
    "pages": "Pages",
    "forms": "Forms",
    "endpoints": "Endpoints",
    "external": "Other origins linked to",
    "observations": "Header, TLS and cookie observations",
}


def form_line(form):
    fields = ", ".join(sorted(field["name"] for field in form["fields"] if field.get("name")))

    return f"{form['method'].upper()} {form['action']} ({fields})"


def snapshot(policy, found, observations):
    """Keeps of a map and its checks only what describes the surface, so two snapshots differ only when the website does."""

    return {
        "version": SNAPSHOT_VERSION,
        "origin": policy["origin"],
        "pages": {page["url"]: f"{page['url']} ({page['status']})" for page in found["pages"]},
        "forms": {line: line for line in map(form_line, found["forms"])},
        "endpoints": {line: line for line in (f"{endpoint['method'].upper()} {endpoint['url']}" for endpoint in found["endpoints"])},
        "external": {origin: origin for origin in found["external"]},
        "observations": {item["id"]: f"{item['severity']}: {item['title']} (on {len(item['urls'])} page(s))" for item in observations},
        "incomplete": found["limit"]["reached"],
    }


def difference(previous, current):
    """Lists what a snapshot has that the one before it didn't, what it no longer has, and what reads differently."""

    changes = []

    for area in AREAS:
        before, after = previous[area], current[area]
        changes += [{"area": area, "change": "added", "item": after[key]} for key in sorted(after.keys() - before.keys())]
        changes += [{"area": area, "change": "removed", "item": before[key]} for key in sorted(before.keys() - after.keys())]
        changes += [
            {"area": area, "change": "changed", "item": after[key], "was": before[key]}
            for key in sorted(after.keys() & before.keys())
            if after[key] != before[key]
        ]

    return changes


def read_previous(policy, name):
    """Reads the snapshot of the run before, refusing one of another website, which would compare nothing."""

    if name is None:
        return None

    previous = common.read_json(name)

    if previous.get("version") != SNAPSHOT_VERSION or previous.get("origin") != policy["origin"] or any(area not in previous for area in AREAS):
        raise common.Problem(f"{name} isn't a snapshot of {policy['origin']} that this version reads, so nothing was compared")

    return previous


def watch(policy, previous_name, fetch=common.fetch):
    """Maps the website, runs the checks, and compares the result with the run before.

    The previous snapshot is checked before anything is sent, and a website that doesn't answer
    is a problem rather than a surface with nothing on it, so the previous snapshot stands.
    """

    previous = read_previous(policy, previous_name)
    found = mapper.crawl(policy, f"{policy['origin']}/", fetch=fetch)

    if not found["pages"]:
        raise common.Problem(f"{policy['origin']} gave no page to read, so nothing was compared and the previous snapshot stands")

    common.write_json(mapper.MAP_FILE, found)
    observations = checks.run(policy, list(CHECK_NAMES), fetch=fetch)
    common.write_json(checks.CHECKS_FILE, {"checks": list(CHECK_NAMES), "observations": observations})

    current = snapshot(policy, found, observations)
    result = {
        "origin": policy["origin"],
        "baseline": previous is None,
        "changes": [] if previous is None else difference(previous, current),
        "counts": {area: len(current[area]) for area in AREAS},
        "incomplete": current["incomplete"],
    }

    common.write_json(SNAPSHOT_FILE, current)
    common.write_json(CHANGES_FILE, result)
    (common.project() / REPORT_FILE).write_text(report(result), encoding="utf-8")

    return result


def report(result):
    """Renders what changed, and nothing else, for the website's owner."""

    counts = ", ".join(f"{count} {AREAS[area].lower()}" for area, count in result["counts"].items())
    lines = [f"# Attack surface of {result['origin']}", ""]

    if result["baseline"]:
        lines += [f"This is the first run, so there is nothing to compare with. The surface was recorded: {counts}.", ""]
    elif not result["changes"]:
        lines += ["Nothing changed since the previous run.", ""]
    else:
        lines += [f"{len(result['changes'])} change(s) since the previous run.", ""]

    for area, title in AREAS.items():
        changes = [change for change in result["changes"] if change["area"] == area]

        if changes:
            lines += [f"## {title}", ""]
            lines += [f"- {change['change'].capitalize()}: {change['item']}" + (f" (was {change['was']})" if "was" in change else "") for change in changes]
            lines.append("")

    if result["incomplete"]:
        lines += ["The map stopped at its page limit, so pages beyond it were not compared.", ""]

    return "\n".join(lines)
