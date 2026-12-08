"""obs correlate: matches the onset of an error to the release that preceded it.

The onset is the time given, or the first rise `obs spike` finds in a metric or in a count of log
lines or Sentry events, or failing that the first line or event counted. Every deploy in the
window before the onset is listed nearest first, and when the Sentry events carry releases, the
release the error first appeared in is named beside them.
"""

from datetime import timedelta

from common import DEPLOYS, EVENTS, add_source, fail, iso, minutes, optional_time, print_json, read_deploys, read_events, read_source, table
from spike import describe


def find_onset(args):
    """Finds when the error began, and says how that was decided.

    With no flag saying what to measure, the Sentry events are counted when they were pulled, and
    the error-level log lines otherwise.
    """

    if args.onset:
        return optional_time(args.onset), "given with --onset"

    if args.metric is None and args.logs is None and not args.events:
        args.events = EVENTS.exists()
        args.logs = None if args.events else []
        args.level = args.level or (None if args.events else ["error"])

    series = read_source(args)
    summaries = [describe(name, points, args.min_score) for name, points in series.items()]
    rises = [(summary["onset"], summary["series"]) for summary in summaries if summary["onset"]]

    if rises:
        onset, name = min(rises)

        return onset, f"the first rise in {name}"

    if args.metric is not None:
        fail("the metric shows no rise; pass the time the error began with --onset, or pull an earlier window")

    counted = [(time, name) for name, points in series.items() for time, value in points if value > 0]

    if not counted:
        fail("nothing was counted, so there is no onset; pass it with --onset, or pull the logs or events first")

    onset, name = min(counted)

    return onset, f"the first of {name}, which show no rise: the error may have begun before the window pulled"


def release_history(start, end):
    """Reads which releases the pulled Sentry events came from, oldest first, when there are any."""

    if not EVENTS.exists():
        return []

    releases = {}

    for event in read_events(start=start, end=end):
        release = event.get("release")

        if not release:
            continue

        seen = releases.setdefault(release, {"release": release, "first": event["time"], "last": event["time"], "events": 0})
        seen["last"] = event["time"]
        seen["events"] += 1

    return sorted(releases.values(), key=lambda release: release["first"])


def candidates(deploys, onset, window):
    """Lists the deploys in the window before the onset, the nearest first."""

    earliest = onset - timedelta(minutes=window)

    return sorted(
        (
            {
                "version": deploy.get("version", "?"),
                "environment": deploy.get("environment"),
                "deployedAt": deploy["time"],
                "minutesBefore": round(minutes(onset - deploy["time"]), 1),
                "url": deploy.get("url"),
            }
            for deploy in deploys
            if earliest <= deploy["time"] <= onset
        ),
        key=lambda deploy: deploy["minutesBefore"],
    )


def same_release(version, release):
    return version == release or str(version).split("@")[-1] == str(release).split("@")[-1]


def verdict(found, releases, window):
    """Says in one line which deploy the onset points to, and whether Sentry's releases agree."""

    if not found:
        return f"No deploy in the {window:g} minutes before the onset: look for a config change, a dependency or load instead."

    nearest = found[0]
    others = f"{len(found) - 1} more in the window" if len(found) > 1 else "the only one in the window"
    line = f"Nearest deploy: {nearest['version']}, {nearest['minutesBefore']:g} minutes before the onset, {others}."

    if not releases:
        return line

    first = releases[0]["release"]
    match = next((deploy for deploy in found if same_release(deploy["version"], first)), None)

    if match is None:
        return f"{line} The first release with the error in Sentry, {first}, is not among the deploys in the window."

    return f"{line} The first release with the error in Sentry, {first}, was deployed {match['minutesBefore']:g} minutes before the onset."


def run(args):
    if args.window <= 0:
        fail("--window is above 0 minutes")

    start, end = optional_time(args.start), optional_time(args.end)
    onset, reason = find_onset(args)
    deploys = read_deploys(args.deploys or DEPLOYS)
    found = candidates(deploys, onset, args.window)
    releases = release_history(start, end)
    after = [deploy for deploy in deploys if deploy["time"] > onset]
    result = {
        "onset": onset,
        "onsetFrom": reason,
        "windowMinutes": args.window,
        "deploys": found,
        "deploysAfterOnset": len(after),
        "releases": releases,
        "verdict": verdict(found, releases, args.window),
    }

    if args.json:
        print_json(result)

        return

    print(f"onset: {iso(onset)} ({reason})")

    if found:
        print(f"deploys in the {args.window:g} minutes before it:")
        print(table([
            (f"  {deploy['version']}", iso(deploy["deployedAt"]), deploy["environment"] or "", f"{deploy['minutesBefore']:g} min before")
            for deploy in found
        ]))

    if releases:
        print("releases the Sentry events came from:")
        print(table([
            (f"  {release['release']}", f"first {iso(release['first'])}", f"last {iso(release['last'])}", f"{release['events']} events")
            for release in releases
        ]))

    print(result["verdict"])
