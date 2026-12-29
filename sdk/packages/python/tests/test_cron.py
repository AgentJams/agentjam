import math
from datetime import UTC, datetime, timedelta

import pytest

from agentjam._cron import (
    compute_next_run,
    compute_shortest_interval,
    is_interval_at_least,
)
from agentjam._types import Cron

MINUTE = 60.0
HOUR = 60 * MINUTE
DAY = 24 * HOUR

START = datetime(2026, 1, 1, tzinfo=UTC)

LOS_ANGELES = "America/Los_Angeles"


def parse_instant(text: str) -> datetime:
    return datetime.fromisoformat(text).replace(tzinfo=UTC)


def compute_shortest_by_walking(
    cron: Cron, start: datetime, horizon: float
) -> float | None:
    until = start + timedelta(seconds=horizon)
    shortest = math.inf
    previous = compute_next_run(cron, start)
    next_run = previous and compute_next_run(cron, previous)
    while previous and next_run and next_run <= until:
        shortest = min(shortest, (next_run - previous).total_seconds())
        previous = next_run
        next_run = compute_next_run(cron, next_run)

    return None if shortest == math.inf else shortest


def list_runs(cron: Cron, after: datetime, count: int) -> list[datetime]:
    runs: list[datetime] = []
    while len(runs) < count and (run := compute_next_run(cron, after)):
        runs.append(run)
        after = run

    return runs


@pytest.mark.parametrize(
    ("expression", "expected"),
    [
        ("*/5 * * * *", 5 * MINUTE),
        ("0,2 * * * *", 2 * MINUTE),
        ("0 9,17 * * 1-5", 8 * HOUR),
        ("0,55 0,23 * * *", 5 * MINUTE),
        ("0 9 1 * *", 28 * DAY),
        ("@weekly", 7 * DAY),
    ],
)
def test_finds_the_shortest_gap_over_a_year(expression: str, expected: float) -> None:
    assert (
        compute_shortest_interval(Cron(expression=expression), start=START) == expected
    )


def test_reads_the_expression_in_its_time_zone_where_daylight_saving_shortens_a_day() -> (
    None
):
    cron = Cron(expression="30 2 * * *", time_zone=LOS_ANGELES)

    assert compute_shortest_interval(cron, start=START) == 23.5 * HOUR


@pytest.mark.parametrize(
    "expression",
    [
        "*/7 * * * *",
        "0 1,3 * * *",
        "30 1,2 * * *",
        "0 */5 * * *",
        "15 2 * * 0",
        "0,55 0,23 * * *",
        "0 9,23 * * *",
    ],
)
def test_matches_walking_every_run_across_daylight_saving_changes(
    expression: str,
) -> None:
    cron = Cron(expression=expression, time_zone=LOS_ANGELES)
    horizon = 6 * DAY

    for start in (parse_instant("2026-03-05T19:00"), parse_instant("2026-10-29T19:00")):
        assert compute_shortest_interval(
            cron, start=start, horizon=horizon
        ) == compute_shortest_by_walking(cron, start, horizon)


def test_counts_only_the_runs_within_the_horizon() -> None:
    cron = Cron(expression="0 9 1 1,7 *")

    assert compute_shortest_interval(cron, start=START, horizon=100 * DAY) is None
    assert compute_shortest_interval(cron, start=START) == 181 * DAY


def test_returns_none_for_a_cron_that_runs_at_most_once_in_the_horizon() -> None:
    assert compute_shortest_interval(Cron(expression="0 0 29 2 *"), start=START) is None


@pytest.mark.parametrize(
    ("expression", "single"),
    [
        ("0 9-9 * * *", "0 9 * * *"),
        ("5-5 9 * * *", "5 9 * * *"),
        ("0 9 24-24 * *", "0 9 24 * *"),
        ("0 9 * 2-2 *", "0 9 * 2 *"),
        ("0 9 * * 3-3", "0 9 * * 3"),
        ("0 9 * * MON-MON", "0 9 * * 1"),
        ("0 9 * * mon-Mon", "0 9 * * 1"),
        ("0 9 * * 1-MON", "0 9 * * 1"),
        ("0 9 * FEB-feb *", "0 9 * 2 *"),
        ("0 09-9 * * *", "0 9 * * *"),
        ("0 9,9-9 * * *", "0 9 * * *"),
        ("0 9,12-12 * * *", "0 9,12 * * *"),
        ("0 9-9/2 * * *", "0 9 * * *"),
        ("0 9 * * 0-0", "0 9 * * 0"),
        ("0 9 * * 7-7", "0 9 * * 0"),
        ("0 9 * * SUN-SUN", "0 9 * * 0"),
    ],
)
def test_reads_a_range_with_equal_ends_as_its_one_value(
    expression: str, single: str
) -> None:
    runs = list_runs(Cron(expression=expression), START, 5)

    assert runs == list_runs(Cron(expression=single), START, 5)


def test_still_reads_a_range_with_distinct_ends_as_every_value_in_it() -> None:
    assert list_runs(Cron(expression="0 9-10 * * *"), START, 3) == [
        parse_instant("2026-01-01T09:00"),
        parse_instant("2026-01-01T10:00"),
        parse_instant("2026-01-02T09:00"),
    ]


def test_finds_a_day_between_runs_of_a_single_hour_range() -> None:
    cron = Cron(expression="0 9-9 * * *")

    assert compute_shortest_interval(cron, start=START) == DAY


def test_keeps_the_daylight_saving_behavior_of_a_single_hour_for_its_range() -> None:
    spring = Cron(expression="30 2-2 * * *", time_zone=LOS_ANGELES)
    fall = Cron(expression="30 1-1 * * *", time_zone=LOS_ANGELES)

    assert list_runs(spring, parse_instant("2026-03-08T00:00"), 2) == [
        parse_instant("2026-03-08T10:00"),
        parse_instant("2026-03-09T09:30"),
    ]
    assert list_runs(fall, parse_instant("2026-11-01T07:00"), 2) == [
        parse_instant("2026-11-01T08:30"),
        parse_instant("2026-11-02T09:30"),
    ]


@pytest.mark.parametrize(
    "expression",
    [
        "60-60 9 * * *",
        "0 24-24 * * *",
        "0 9 0-0 * *",
        "0 9 32-32 * *",
        "0 9 * 13-13 *",
        "0 9 * * 8-8",
        "0 9-9/0 * * *",
    ],
)
def test_refuses_a_range_with_equal_ends_out_of_range(expression: str) -> None:
    with pytest.raises(ValueError, match="not acceptable"):
        compute_next_run(Cron(expression=expression), START)


def test_holds_when_every_gap_is_at_least_the_minimum() -> None:
    assert is_interval_at_least(Cron(expression="*/5 * * * *"), 5 * MINUTE, start=START)


def test_fails_once_any_gap_is_shorter_than_the_minimum() -> None:
    every_five = Cron(expression="*/5 * * * *")
    two_apart = Cron(expression="0,2 * * * *")

    assert not is_interval_at_least(every_five, 6 * MINUTE, start=START)
    assert not is_interval_at_least(two_apart, 5 * MINUTE, start=START)


def test_holds_for_a_cron_that_runs_at_most_once_in_the_horizon() -> None:
    assert is_interval_at_least(Cron(expression="0 0 29 2 *"), DAY, start=START)


def test_computes_the_next_run_strictly_after_an_instant() -> None:
    cron = Cron(expression="0 9 * * *")

    assert compute_next_run(cron, parse_instant("2026-01-01T09:00")) == parse_instant(
        "2026-01-02T09:00"
    )


def test_runs_a_fixed_time_in_a_spring_gap_at_the_gap_end() -> None:
    cron = Cron(expression="30 2 * * *", time_zone=LOS_ANGELES)

    assert list_runs(cron, parse_instant("2026-03-08T00:00"), 2) == [
        parse_instant("2026-03-08T10:00"),
        parse_instant("2026-03-09T09:30"),
    ]


def test_skips_a_spring_gap_for_an_interval_cron() -> None:
    cron = Cron(expression="0 0-23/2 * * *", time_zone=LOS_ANGELES)

    assert list_runs(cron, parse_instant("2026-03-08T07:59"), 2) == [
        parse_instant("2026-03-08T08:00"),
        parse_instant("2026-03-08T11:00"),
    ]


def test_runs_a_fixed_time_once_in_a_repeated_hour() -> None:
    cron = Cron(expression="30 1 * * *", time_zone=LOS_ANGELES)

    assert list_runs(cron, parse_instant("2026-11-01T07:00"), 2) == [
        parse_instant("2026-11-01T08:30"),
        parse_instant("2026-11-02T09:30"),
    ]


def test_runs_an_interval_cron_on_both_passes_of_a_repeated_hour() -> None:
    cron = Cron(expression="*/20 1 * * *", time_zone=LOS_ANGELES)

    assert list_runs(cron, parse_instant("2026-11-01T07:59"), 7) == [
        parse_instant("2026-11-01T08:00"),
        parse_instant("2026-11-01T08:20"),
        parse_instant("2026-11-01T08:40"),
        parse_instant("2026-11-01T09:00"),
        parse_instant("2026-11-01T09:20"),
        parse_instant("2026-11-01T09:40"),
        parse_instant("2026-11-02T09:00"),
    ]
