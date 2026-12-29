import math
import re
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from itertools import takewhile
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from croniter import CroniterBadDateError, CroniterError, croniter

from agentjam._types import Cron

DEFAULT_TIME_ZONE = "UTC"

SECOND = timedelta(seconds=1)

MINUTE = 60.0

YEAR = 365 * 24 * 60 * MINUTE

SEARCH_LIMIT = timedelta(days=100 * 366)

NICKNAMES = {
    "@yearly": "0 0 1 1 *",
    "@annually": "0 0 1 1 *",
    "@monthly": "0 0 1 * *",
    "@weekly": "0 0 * * 0",
    "@daily": "0 0 * * *",
    "@midnight": "0 0 * * *",
    "@hourly": "0 * * * *",
}

MONTHS = [
    "jan",
    "feb",
    "mar",
    "apr",
    "may",
    "jun",
    "jul",
    "aug",
    "sep",
    "oct",
    "nov",
    "dec",
]

WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"]

FIELD_NAMES: tuple[dict[str, int], ...] = (
    {},
    {},
    {},
    {name: number for number, name in enumerate(MONTHS, start=1)},
    {name: number for number, name in enumerate(WEEKDAYS)},
)

RANGE = re.compile(r"([0-9]+|[a-z]+)-([0-9]+|[a-z]+)(?:/0*[1-9][0-9]*)?", re.IGNORECASE)


def is_wild(part: str) -> bool:
    return any(marker in part for marker in "*?/")


def read_value(text: str, names: dict[str, int]) -> int | None:
    return int(text) if text.isdigit() else names.get(text.lower())


def collapse_single_range(item: str, names: dict[str, int]) -> str:
    """Collapses a range with equal ends, such as 9-9, to its one value, which croniter would widen to the whole field."""
    match = RANGE.fullmatch(item)
    if match is None:
        return item

    start = read_value(match[1], names)
    is_single = start is not None and start == read_value(match[2], names)

    return match[1] if is_single else item


def collapse_single_ranges(parts: list[str]) -> str:
    return " ".join(
        ",".join(collapse_single_range(item, names) for item in part.split(","))
        for part, names in zip(parts, FIELD_NAMES, strict=True)
    )


def load_zone(time_zone: str) -> ZoneInfo:
    try:
        return ZoneInfo(time_zone)
    except (ZoneInfoNotFoundError, ValueError):
        raise ValueError(
            f'Time zone "{time_zone}" isn\'t an IANA time zone, such as "America/New_York"'
        ) from None


@dataclass(frozen=True)
class Timetable:
    """The instants a cron runs at in its time zone, following Vixie cron across daylight saving changes.

    A fixed-time cron, with no wildcard or step in its minutes and hours, runs once at the first pass of a
    repeated time, and at the end of a gap on the same day. Any other cron runs on both passes and skips gaps.
    """

    expression: str
    zone: ZoneInfo
    fixed: bool

    def find_next(self, after: datetime) -> datetime | None:
        wall = self.convert_to_wall(after)
        repeat = None if self.fixed else self.measure_repeat(after, fold=0)
        if repeat is None:
            return self.find_first(wall, after, forward=True)

        runs = [
            run for run in self.list_runs(wall - repeat, wall + repeat) if run > after
        ]

        return (
            min(runs) if runs else self.find_first(wall + repeat, after, forward=True)
        )

    def find_previous(self, before: datetime) -> datetime | None:
        wall = self.convert_to_wall(before)
        repeat = self.measure_repeat(before, fold=1)
        if repeat is None:
            return self.find_first(wall, before, forward=False)

        runs = [
            run for run in self.list_runs(wall - repeat, wall + repeat) if run < before
        ]

        return (
            max(runs) if runs else self.find_first(wall - repeat, before, forward=False)
        )

    def list_runs(self, first: datetime, last: datetime) -> list[datetime]:
        """Lists every instant the wall-clock matches from `first` to `last` run at, around a repeated span."""
        walls = takewhile(
            lambda wall: wall <= last, self.iterate_walls(first, forward=True)
        )

        return [instant for wall in walls for instant in self.list_instants(wall)]

    def find_first(
        self, wall: datetime, bound: datetime, *, forward: bool
    ) -> datetime | None:
        """Finds the first run past `bound`, walking wall-clock matches from `wall` in the given direction."""
        for candidate in self.iterate_walls(wall, forward=forward):
            if abs(candidate - wall) > SEARCH_LIMIT:
                return None

            instants = self.list_instants(candidate)
            for instant in instants if forward else reversed(instants):
                if (instant > bound) if forward else (instant < bound):
                    return instant

        return None

    def iterate_walls(self, wall: datetime, *, forward: bool) -> Iterator[datetime]:
        walls = croniter(self.expression, wall - SECOND if forward else wall + SECOND)
        try:
            while True:
                yield walls.get_next(datetime) if forward else walls.get_prev(datetime)
        except CroniterBadDateError:
            return

    def list_instants(self, wall: datetime) -> list[datetime]:
        """Lists the instants a matching wall-clock time runs at, oldest first."""
        earlier = wall.replace(tzinfo=self.zone, fold=0)
        later = wall.replace(tzinfo=self.zone, fold=1)
        if self.convert_to_wall(earlier) != wall:
            end = self.find_gap_end(wall)

            return [end] if self.fixed and end is not None else []

        if self.fixed or earlier.utcoffset() == later.utcoffset():
            return [earlier.astimezone(UTC)]

        return [earlier.astimezone(UTC), later.astimezone(UTC)]

    def find_gap_end(self, wall: datetime) -> datetime | None:
        """Finds the first instant after the gap `wall` falls in, if it's on the same day."""
        low = int(wall.replace(tzinfo=self.zone, fold=1).timestamp())
        high = int(wall.replace(tzinfo=self.zone, fold=0).timestamp())
        shifted = self.read_offset(datetime.fromtimestamp(high, UTC))
        while high - low > 1:
            middle = (low + high) // 2
            if self.read_offset(datetime.fromtimestamp(middle, UTC)) == shifted:
                high = middle
            else:
                low = middle

        end = datetime.fromtimestamp(high, UTC)

        return end if self.convert_to_wall(end).date() == wall.date() else None

    def measure_repeat(self, instant: datetime, *, fold: int) -> timedelta | None:
        """Measures the repeated wall-clock span `instant` falls in, while it's on the pass `fold` of it."""
        local = instant.astimezone(UTC).astimezone(self.zone)
        earlier = local.replace(fold=0).utcoffset()
        later = local.replace(fold=1).utcoffset()
        if local.fold != fold or earlier is None or later is None:
            return None

        return earlier - later if earlier > later else None

    def read_offset(self, instant: datetime) -> timedelta | None:
        return instant.astimezone(self.zone).utcoffset()

    def convert_to_wall(self, instant: datetime) -> datetime:
        return instant.astimezone(UTC).astimezone(self.zone).replace(tzinfo=None)


def construct_timetable(cron: Cron) -> Timetable:
    time_zone = DEFAULT_TIME_ZONE if cron.time_zone is None else cron.time_zone
    zone = load_zone(time_zone)
    expression = NICKNAMES.get(cron.expression.strip().lower(), cron.expression)
    parts = expression.split()
    if len(parts) != 5:
        raise ValueError(
            f"CronPattern: mode '5-part' requires exactly 5 parts, but pattern "
            f"'{expression}' has {len(parts)} parts."
        )

    collapsed = collapse_single_ranges(parts)
    try:
        croniter(collapsed)
    except CroniterError as error:
        raise ValueError(str(error)) from None

    minute, hour = parts[:2]

    return Timetable(collapsed, zone, not is_wild(minute) and not is_wild(hour))


def compute_next_run(cron: Cron, after: datetime) -> datetime | None:
    return construct_timetable(cron).find_next(after)


def compute_shortest_within(
    timetable: Timetable, first: datetime, last: datetime
) -> float:
    shortest = math.inf
    run = first
    next_run = timetable.find_next(run)
    while next_run is not None and next_run <= last:
        shortest = min(shortest, (next_run - run).total_seconds())
        run = next_run
        next_run = timetable.find_next(run)

    return shortest


def scan_shortest_gap(
    cron: Cron,
    start: datetime | None,
    horizon: float,
    is_short_enough: Callable[[float], bool],
) -> float | None:
    """Finds the shortest gap between runs, stopping early once `is_short_enough` holds for it.

    Every day's runs share one time of day pattern, so only days a time zone shift or the horizon reshapes are walked run by run.
    """
    timetable = construct_timetable(cron)
    midnight = Timetable("0 0 * * *", timetable.zone, fixed=True)
    since = start or datetime.now(UTC)
    until = since + timedelta(seconds=horizon)
    shortest = math.inf
    ordinary: float | None = None
    previous: datetime | None = None
    first = timetable.find_next(since)
    while first is not None and first <= until and not is_short_enough(shortest):
        day_end = midnight.find_next(first) or until
        day_last = timetable.find_previous(day_end - SECOND) or first
        is_truncated = day_last > until
        last = until if is_truncated else day_last
        is_ordinary = (
            previous is not None
            and not is_truncated
            and timetable.read_offset(first) == timetable.read_offset(day_last)
        )
        if previous is not None:
            shortest = min(shortest, (first - previous).total_seconds())

        if not is_ordinary or ordinary is None:
            within = compute_shortest_within(timetable, first, last)
            if is_ordinary:
                ordinary = within

            shortest = min(shortest, within)
        else:
            shortest = min(shortest, ordinary)

        previous = last
        first = timetable.find_next(last)

    return None if shortest == math.inf else shortest


def compute_shortest_interval(
    cron: Cron, *, start: datetime | None = None, horizon: float = YEAR
) -> float | None:
    """Computes the shortest gap between consecutive runs of a cron, read in its time zone across daylight saving changes.

    Use it to refuse schedules that would run more often than an agent allows.

    Args:
        cron: The cron expression and its time zone.
        start: When to start looking, as a timezone-aware datetime. Defaults to now.
        horizon: How far past `start` to look, in seconds. Defaults to a year.
    Returns:
        The shortest gap in seconds, or None if the cron runs at most once in that span.
    Raises:
        ValueError: If the expression or time zone is invalid.
    """
    return scan_shortest_gap(cron, start, horizon, lambda gap: gap <= MINUTE)


def is_interval_at_least(
    cron: Cron,
    minimum: float,
    *,
    start: datetime | None = None,
    horizon: float = YEAR,
) -> bool:
    """Checks that no two consecutive runs of a cron are closer than `minimum`, such as in `on_proposal` before accepting a schedule.

    Args:
        cron: The cron expression and its time zone.
        minimum: The shortest gap allowed between runs, in seconds.
        start: When to start looking, as a timezone-aware datetime. Defaults to now.
        horizon: How far past `start` to look, in seconds. Defaults to a year.
    Returns:
        Whether every gap in that span is at least `minimum`.
    Raises:
        ValueError: If the expression or time zone is invalid.
    """
    shortest = scan_shortest_gap(cron, start, horizon, lambda gap: gap < minimum)

    return shortest is None or shortest >= minimum
