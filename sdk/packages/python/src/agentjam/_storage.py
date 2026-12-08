import asyncio
from collections.abc import Awaitable, Callable
from typing import TypeVar

import httpx

from agentjam._backoff import BackoffTiming, compute_backoff

T = TypeVar("T")

DEFAULT_RETRY = BackoffTiming()

MAX_FAILURES = 5
"""How many times in a row a failed storage request is retried before the transfer gives up."""


class StorageRefusal(Exception):
    """Storage answered a transfer with an error status."""

    def __init__(self, status: int) -> None:
        super().__init__(f"storage answered with {status}")
        self.status = status


def is_retryable(error: BaseException) -> bool:
    """Whether a storage request that failed with `error` may succeed if sent again."""
    if isinstance(error, StorageRefusal):
        return error.status >= 500 or error.status in (408, 429)

    return isinstance(error, httpx.TransportError)


async def retry_storage(
    request: Callable[[], Awaitable[T]],
    *,
    is_worth_retry: Callable[[BaseException], bool] = is_retryable,
    retry: BackoffTiming = DEFAULT_RETRY,
) -> T:
    """Sends a storage request until it succeeds, backing off between attempts.

    Args:
        request: Sends the request once.
        is_worth_retry: Whether an attempt's error may clear up on another attempt.
        retry: How long to back off between attempts.
    Returns:
        What the first successful attempt returned.
    Raises:
        Exception: The last attempt's error, once it isn't worth retrying or too many attempts failed.
    """
    failures = 0

    while True:
        try:
            return await request()
        except Exception as error:
            if not is_worth_retry(error) or failures >= MAX_FAILURES:
                raise

            await asyncio.sleep(compute_backoff(failures, retry))
            failures += 1
