"""obs chart: renders a metric, or a count of log lines or Sentry events, as a PNG for the report.

Deploys, alerts and any time given with `--mark` are drawn as vertical lines over the series, so
the chart shows what the report claims: what changed, and what happened just before it. The
chart is saved under the evidence's charts and printed as a `view:` line, which shows it to you.
"""

import re
from pathlib import Path

from common import ALERTS, CHARTS, DEPLOYS, add_source, fail, parse_time, read_alerts, read_deploys, read_source

# WARNING: matplotlib is the one package this command needs beyond the standard library. It is imported
# here so the other commands still run where it isn't installed, and `chart` says so when it is missing.
try:
    import matplotlib

    matplotlib.use("Agg")

    from matplotlib import dates, pyplot
except ImportError:
    pyplot = None

MAX_SERIES = 8
MAX_LABEL_CHARS = 28
LEAD_SHARE = 0.15
MARK_COLORS = {"deploy": "#2563eb", "alert": "#dc2626", "mark": "#6b7280"}


def slug(text):
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")[:60] or "chart"


def marks(args, series):
    """Collects the vertical lines to draw: each `--mark`, and when asked for, the deploys and alerts the series spans.

    A deploy or an alert shortly before the first point is drawn too, since what preceded a change is what a chart is for.
    """

    times = [time for points in series.values() for time, _ in points]
    start, end = min(times) - LEAD_SHARE * (max(times) - min(times)), max(times)
    found = []

    if args.deploys:
        found += [("deploy", deploy["time"], str(deploy.get("version", "deploy"))) for deploy in read_deploys(DEPLOYS, start, end)]

    if args.alerts:
        found += [("alert", alert["time"], str(alert.get("title", "alert"))) for alert in read_alerts(ALERTS, start, end)]

    for mark in args.mark or []:
        time, _, label = mark.partition("=")
        found.append(("mark", parse_time(time), label or "mark"))

    return found


def draw(series, lines, title, path):
    """Draws each series as a line and each mark as a labelled vertical line, and saves the figure."""

    figure, axes = pyplot.subplots(figsize=(10, 5), dpi=120)

    for name, points in series.items():
        axes.plot([time for time, _ in points], [value for _, value in points], linewidth=1.6, label=name[:60])

    for kind, time, label in lines:
        axes.axvline(time, color=MARK_COLORS[kind], linestyle="--", linewidth=1.1)
        axes.text(
            time, 0.97, f" {label[:MAX_LABEL_CHARS]}",
            transform=axes.get_xaxis_transform(), color=MARK_COLORS[kind], rotation=90, va="top", ha="left", fontsize=8,
        )

    axes.set_title(title)
    axes.xaxis.set_major_formatter(dates.DateFormatter("%m-%d %H:%M"))
    axes.grid(True, alpha=0.3)
    axes.legend(loc="best", fontsize=8)
    figure.autofmt_xdate()
    figure.tight_layout()
    path.parent.mkdir(parents=True, exist_ok=True)
    figure.savefig(path)
    pyplot.close(figure)


def run(args):
    if pyplot is None:
        fail("matplotlib isn't installed, so charts can't be drawn here")

    series = {name: points for name, points in read_source(args).items() if points}

    if not series:
        fail("there are no points to chart; widen --from and --to, or pull the data first")

    if len(series) > MAX_SERIES:
        fail(f"the metric has {len(series)} series; pick at most {MAX_SERIES} with --series")

    title = args.title or ", ".join(series)[:80]
    path = CHARTS / f"{slug(title)}.png" if args.out is None else Path(args.out)

    if path.suffix.lower() != ".png":
        fail("--out is a .png file")

    draw(series, marks(args, series), title, path)
    print(f"view: {path}")
