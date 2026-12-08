from collections.abc import Iterator
from unittest.mock import AsyncMock

import pytest
import time_machine

from agentjam._idempotency import IdempotencyCache

WINDOW = 1.0


async def answer(text: str) -> str:
    return text


@pytest.fixture
def clock() -> Iterator[time_machine.Traveller]:
    with time_machine.travel(0, tick=False) as traveller:
        yield traveller


async def test_answers_a_repeated_key_with_the_first_response() -> None:
    cache = IdempotencyCache[str](WINDOW)
    respond = AsyncMock(return_value="first")

    first = cache.remember("key", respond)
    second = cache.remember("key", respond)

    assert first.repeated is False
    assert second.repeated is True
    assert await second.response == "first"
    respond.assert_awaited_once()


async def test_keeps_unreleased_responses_however_old_they_get(
    clock: time_machine.Traveller,
) -> None:
    cache = IdempotencyCache[str](WINDOW)

    cache.remember("running", lambda: answer("task"))
    clock.shift(WINDOW * 10)

    assert cache.remember("running", lambda: answer("again")).repeated is True


async def test_forgets_released_responses_once_the_window_passes(
    clock: time_machine.Traveller,
) -> None:
    cache = IdempotencyCache[str](WINDOW)

    cache.remember("old", lambda: answer("old"))
    cache.release("old")
    clock.shift(WINDOW / 2)
    cache.remember("young", lambda: answer("young"))
    cache.release("young")
    clock.shift(WINDOW / 2)

    assert cache.remember("young", lambda: answer("again")).repeated is True
    assert cache.remember("old", lambda: answer("again")).repeated is False


async def test_forgets_a_key_only_while_it_still_holds_the_given_response() -> None:
    cache = IdempotencyCache[str](WINDOW)
    stale = cache.remember("key", lambda: answer("stale")).response

    cache.forget("key", stale)
    fresh = cache.remember("key", lambda: answer("fresh")).response
    cache.forget("key", stale)

    assert await cache.remember("key", lambda: answer("again")).response == await fresh
    await stale
