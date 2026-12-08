import random
from dataclasses import dataclass


@dataclass(frozen=True, kw_only=True)
class BackoffTiming:
    delay: float = 0.5
    """Seconds before the first retry, doubling after each failed attempt."""
    max_delay: float = 30


def compute_backoff(attempt: int, timing: BackoffTiming) -> float:
    """Returns a jittered delay, in seconds, before retrying after `attempt` failures."""
    ceiling = min(timing.max_delay, timing.delay * 2.0**attempt)

    return ceiling * (0.5 + random.random() / 2)
