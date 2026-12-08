"""obs cluster: groups log lines by the template they were printed from.

Drain3 learns each template by lining up messages that differ only in their variable parts, so
thousands of lines become a few dozen rows: how often each template was printed, when it was
first and last seen, and one line as an example. `--since` marks the templates that first
appeared at or after a time, which is where an incident's new errors show.
"""

import json

from common import fail, first_line, iso, matching, optional_time, print_json, read_logs, table, write_text

# WARNING: Drain3 is the one package this command needs beyond the standard library. It is imported
# here so the other commands still run where it isn't installed, and `cluster` says so when it is missing.
try:
    from drain3 import TemplateMiner
    from drain3.masking import MaskingInstruction
    from drain3.template_miner_config import TemplateMinerConfig
except ImportError:
    TemplateMiner = None

MAX_MESSAGE_CHARS = 500

MASKS = [
    (r"\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b", "UUID"),
    (r"\b(?:[0-9]{1,3}\.){3}[0-9]{1,3}(?::[0-9]+)?\b", "IP"),
    (r"\b(?:0x)?[0-9a-fA-F]{12,}\b", "HEX"),
    (r"\b[0-9]+(?:\.[0-9]+)?(?:ms|s|m|h|kb|mb|gb|KB|MB|GB|%)?\b", "NUM"),
]


def template_miner(similarity, depth):
    if TemplateMiner is None:
        fail("Drain3 isn't installed, so logs can't be clustered here")

    config = TemplateMinerConfig()
    config.profiling_enabled = False
    config.drain_sim_th = similarity
    config.drain_depth = depth
    config.masking_instructions = [MaskingInstruction(pattern, name) for pattern, name in MASKS]

    return TemplateMiner(config=config)


def cluster(records, similarity, depth):
    """Groups log records by template.

    Returns one row per template with how many records it covers, when it was first and last
    seen, how many of its records are errors, and its first record as an example, the most
    common template first.
    """

    miner = template_miner(similarity, depth)
    seen = {}

    for record in records:
        message = first_line(record["message"], MAX_MESSAGE_CHARS)

        if not message:
            continue

        found = miner.add_log_message(message)
        row = seen.setdefault(found["cluster_id"], {"count": 0, "first": record["time"], "example": message, "levels": {}})
        level = str(record["level"] or "none").lower()
        row["count"] += 1
        row["last"] = record["time"]
        row["levels"][level] = row["levels"].get(level, 0) + 1

    templates = {found.cluster_id: found.get_template() for found in miner.drain.clusters}

    return sorted(
        ({"template": templates[cluster_id], **row} for cluster_id, row in seen.items()),
        key=lambda row: (-row["count"], row["first"]),
    )


def run(args):
    start, end, since = optional_time(args.start), optional_time(args.end), optional_time(args.since)

    if not 0 < args.similarity <= 1:
        fail("--similarity is above 0 and at most 1")

    if args.top < 1:
        fail("--top is at least 1")

    records = matching(read_logs(args.files, start, end), args.level, args.grep)

    if not records:
        fail("no log lines match; widen --level, --grep, --from or --to")

    rows = cluster(records, args.similarity, args.depth)

    if args.new_only and since is None:
        fail("--new-only needs --since, the time to count as new from")

    for row in rows:
        row["new"] = since is not None and row["first"] >= since

    found = len(rows)
    rows = [row for row in rows if row["new"]] if args.new_only else rows

    if args.out:
        write_text(args.out, json.dumps(rows, indent=1, default=iso) + "\n")

    shown = rows[: args.top]

    if args.json:
        print_json(shown)
    else:
        print(f"{len(records)} lines in {found} templates" + (f", {sum(row['new'] for row in rows)} new since {iso(since)}" if since else ""))
        print(table([
            (row["count"], "new" if row["new"] else "", f"{iso(row['first'])} to {iso(row['last'])}", row["template"])
            for row in shown
        ]))

        if len(rows) > len(shown):
            print(f"[{len(rows) - len(shown)} more templates; raise --top, or write them all with --out]")

    if args.out:
        print(f"wrote {len(rows)} templates to {args.out}")
