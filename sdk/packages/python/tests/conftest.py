import asyncio
from collections.abc import AsyncIterator
from datetime import UTC, datetime

import pytest

from agentjam import _cron
from agentjam._relay import schedules
from agentjam._tools import schedules as schedule_tools
from tests.helpers import FakeClock, NextRuns, launched

CLOCK_START = datetime(2026, 1, 5, 8, tzinfo=UTC)


@pytest.fixture(autouse=True)
def next_runs(monkeypatch: pytest.MonkeyPatch) -> NextRuns:
    """Wraps `compute_next_run`, so `start_first_runs_right_away()` can start first runs right away."""
    runs = NextRuns(_cron.compute_next_run)
    monkeypatch.setattr(_cron, "compute_next_run", runs)

    return runs


@pytest.fixture(autouse=True)
async def close_launched() -> AsyncIterator[None]:
    """Closes every agent the test launched, so none outlives its event loop."""
    yield

    agents = list(launched)
    launched.clear()
    await asyncio.gather(*(agent.close() for agent in agents), return_exceptions=True)


@pytest.fixture
async def clock(monkeypatch: pytest.MonkeyPatch) -> FakeClock:
    """Fakes the event loop's clock and the wall clocks of the MemoryRelay and schedule tools from `CLOCK_START`, which tests move with `advance()`."""
    loop = asyncio.get_running_loop()
    fake = FakeClock(loop, CLOCK_START)
    monkeypatch.setattr(loop, "time", fake.time)
    monkeypatch.setattr(schedules, "get_now", fake.now)
    monkeypatch.setattr(schedule_tools, "get_now", fake.now)

    return fake
