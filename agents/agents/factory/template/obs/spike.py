"""obs spike: finds where a metric, or a count of log lines or Sentry events, changes level.

A change point is where the mean of what follows differs most from the mean of what came before,
measured against how much the values vary within each side. The series is split at its strongest
change point and each side is searched again, so a spike that rises and falls shows both edges.
"""

import math

from common import add_source, fail, iso, print_json, read_source

MIN_SEGMENT = 3
MAX_CHANGES = 3

# WARNING: a series that is flat on both sides of a step has no spread to measure the step against,
# which would score any step as infinitely strong. Its spread is taken as at least this share of
# the series' mean size instead.
NOISE_FLOOR = 0.05


def strongest_split(values, offset=0):
    """Finds the index that splits values into the two most different levels.

    Returns the index of the first value after the change, counted from `offset`, with the score
    of the split: the shift in the mean in units of its standard error. Returns None when the
    values are too few to split into two segments of `MIN_SEGMENT`.
    """

    count = len(values)

    if count < 2 * MIN_SEGMENT:
        return None

    total = sum(values)
    squares = sum(value * value for value in values)
    floor = NOISE_FLOOR * sum(abs(value) for value in values) / count
    best = None

    if floor == 0:
        return None

    left_sum = sum(values[: MIN_SEGMENT - 1])
    left_squares = sum(value * value for value in values[: MIN_SEGMENT - 1])

    for index in range(MIN_SEGMENT, count - MIN_SEGMENT + 1):
        left_sum += values[index - 1]
        left_squares += values[index - 1] ** 2
        right_count = count - index
        before = left_sum / index
        after = (total - left_sum) / right_count
        within = (left_squares - index * before * before) + ((squares - left_squares) - right_count * after * after)
        spread = max(math.sqrt(max(within, 0.0) / (count - 2)), floor)
        score = abs(after - before) / (spread * math.sqrt(1 / index + 1 / right_count))

        if best is None or score > best["score"]:
            best = {"index": offset + index, "score": score, "before": before, "after": after}

    return best


def change_points(values, min_score):
    """Finds up to `MAX_CHANGES` change points by splitting at the strongest and searching each side again."""

    found = []
    segments = [(0, len(values))]

    while segments and len(found) < MAX_CHANGES:
        candidates = [split for start, end in segments if (split := strongest_split(values[start:end], start))]
        candidates = [split for split in candidates if split["score"] >= min_score]

        if not candidates:
            break

        best = max(candidates, key=lambda split: split["score"])
        start, end = next((start, end) for start, end in segments if start < best["index"] < end)
        segments.remove((start, end))
        segments += [(start, best["index"]), (best["index"], end)]
        found.append(best)

    return sorted(found, key=lambda split: split["index"])


def describe(name, points, min_score):
    """Summarises one series: its change points in time order, its peak, and the first rise as its onset."""

    values = [value for _, value in points]
    changes = [
        {
            "at": points[split["index"]][0],
            "before": split["before"],
            "after": split["after"],
            "direction": "up" if split["after"] > split["before"] else "down",
            "score": split["score"],
        }
        for split in change_points(values, min_score)
    ]
    peak = max(points, key=lambda point: point[1]) if points else None
    onset = next((change["at"] for change in changes if change["direction"] == "up"), None)

    return {
        "series": name,
        "points": len(points),
        "changes": changes,
        "onset": onset,
        "peak": {"at": peak[0], "value": peak[1]} if peak else None,
    }


def number(value):
    return f"{value:.4g}"


def render(summary):
    lines = [f"{summary['series']}: {summary['points']} points"]

    if summary["points"] < 2 * MIN_SEGMENT:
        return "\n".join([*lines, f"  too few points to find a change; at least {2 * MIN_SEGMENT} are needed"])

    if not summary["changes"]:
        lines.append("  no change point: the level holds steady across the window")

    for change in summary["changes"]:
        ratio = f", x{change['after'] / change['before']:.2f}" if change["before"] > 0 else ""

        lines.append(
            f"  {change['direction']} at {iso(change['at'])}: mean {number(change['before'])} -> {number(change['after'])}{ratio} "
            f"(score {change['score']:.1f})"
        )

    if summary["onset"]:
        lines.append(f"  onset: {iso(summary['onset'])}")

    peak = summary["peak"]
    lines.append(f"  peak: {number(peak['value'])} at {iso(peak['at'])}")

    return "\n".join(lines)


def run(args):
    if args.min_score <= 0:
        fail("--min-score is above 0")

    summaries = [describe(name, points, args.min_score) for name, points in read_source(args).items()]

    if not summaries:
        fail("there is nothing to measure")

    if args.json:
        print_json(summaries)

        return

    print("\n".join(render(summary) for summary in summaries))
