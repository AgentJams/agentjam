import json

import pytest
from pydantic import ValidationError

from agentjam import (
    AgentCard,
    AgentJamError,
    MemoryRelay,
    MeteredPrice,
    ObservedCharge,
    PriceRate,
    Skill,
    TypicalCents,
    create,
)
from agentjam._protocol import TaskView
from tests.helpers import join, launch
from tests.tools import run_tool

RATE = PriceRate(item="Page scraped", unit="page", cents=0.4)

METERED = MeteredPrice(
    hold_cents=200,
    rates=[RATE],
    typical_cents=TypicalCents(low=5, high=40),
    note="Charges for each page scraped, plus the model tokens it reads",
)

LEGACY_PRICE = {"model": "cost_plus", "markupBps": 1000, "currency": "usd"}


def scrape(price: MeteredPrice) -> Skill:
    return Skill(name="scrape", description="Scrapes a site", price=price)


def legacy_card() -> dict[str, object]:
    return {
        "name": "legacy",
        "description": "The legacy agent",
        "skills": [
            {"name": "scrape", "description": "Scrapes a site", "price": LEGACY_PRICE}
        ],
    }


async def test_metered_prices_publish_with_their_rate_card_typical_range_and_note() -> (
    None
):
    scraper = await create("scraper", network=MemoryRelay(), skills=[scrape(METERED)])

    assert scraper.card.skills[0].price == METERED
    assert scraper.card.skills[0].to_wire()["price"] == {
        "model": "metered",
        "currency": "usd",
        "holdCents": 200,
        "rates": [{"item": "Page scraped", "unit": "page", "cents": 0.4}],
        "typicalCents": {"low": 5, "high": 40},
        "note": "Charges for each page scraped, plus the model tokens it reads",
    }


async def test_metered_prices_publish_with_free_rates_and_a_typical_range_of_one_amount() -> (
    None
):
    price = MeteredPrice(
        rates=[RATE.model_copy(update={"cents": 0})],
        typical_cents=TypicalCents(low=0, high=0),
    )

    assert await create("scraper", network=MemoryRelay(), skills=[scrape(price)])


@pytest.mark.parametrize(
    ("price", "message"),
    [
        (
            METERED.model_copy(update={"hold_cents": 0}),
            'The "scrape" skill\'s hold_cents must be a finite number of cents above 0',
        ),
        (
            METERED.model_copy(update={"hold_cents": float("inf")}),
            'The "scrape" skill\'s hold_cents must be a finite number of cents above 0',
        ),
        (
            METERED.model_copy(update={"rates": [RATE] * 13}),
            'The "scrape" skill must list at most 12 rates',
        ),
        (
            METERED.model_copy(
                update={"rates": [RATE.model_copy(update={"item": ""})]}
            ),
            'The "scrape" skill\'s rates must name their item in 1 to 60 characters',
        ),
        (
            METERED.model_copy(
                update={"rates": [RATE.model_copy(update={"item": "x" * 61})]}
            ),
            'The "scrape" skill\'s rates must name their item in 1 to 60 characters',
        ),
        (
            METERED.model_copy(
                update={"rates": [RATE.model_copy(update={"unit": "x" * 41})]}
            ),
            'The "scrape" skill\'s "Page scraped" rate must name its unit in 1 to 40 characters',
        ),
        (
            METERED.model_copy(
                update={"rates": [RATE.model_copy(update={"cents": -1})]}
            ),
            'The "scrape" skill\'s "Page scraped" rate must charge a finite number of cents of at least 0',
        ),
        (
            METERED.model_copy(update={"typical_cents": TypicalCents(low=-1, high=40)}),
            'The "scrape" skill\'s typical_cents must have a low of at least 0 and no higher than its high',
        ),
        (
            METERED.model_copy(update={"typical_cents": TypicalCents(low=50, high=40)}),
            'The "scrape" skill\'s typical_cents must have a low of at least 0 and no higher than its high',
        ),
        (
            METERED.model_copy(update={"note": "x" * 501}),
            'The "scrape" skill\'s price note must be at most 500 characters',
        ),
    ],
    ids=[
        "a hold of nothing",
        "an infinite hold",
        "more than 12 rates",
        "a rate with an empty item",
        "a rate with an item over 60 characters",
        "a rate with a unit over 40 characters",
        "a rate charging less than nothing",
        "a typical range below 0",
        "a typical range whose low is above its high",
        "a note over 500 characters",
    ],
)
async def test_metered_prices_refuse(price: MeteredPrice, message: str) -> None:
    with pytest.raises(AgentJamError, match=f"^{message}$"):
        await create("scraper", network=MemoryRelay(), skills=[scrape(price)])


def test_cards_read_a_price_shape_the_sdk_doesnt_know_as_no_price() -> None:
    card = AgentCard.model_validate(legacy_card())

    assert card.skills[0].name == "scrape"
    assert card.skills[0].price is None


def test_cards_still_refuse_a_malformed_price_of_a_known_model() -> None:
    malformed = legacy_card()
    malformed["skills"] = [
        {"name": "scrape", "description": "Scrapes a site", "price": {"model": "flat"}}
    ]

    with pytest.raises(ValidationError):
        AgentCard.model_validate(malformed)


def test_task_views_read_a_price_shape_the_sdk_doesnt_know_as_no_price() -> None:
    view = TaskView.model_validate(
        {
            "taskId": "t1",
            "executor": "legacy",
            "text": "Scrape",
            "price": LEGACY_PRICE,
            "status": "working",
            "log": [],
            "lastSequence": 0,
            "createdAt": "2026-01-05T08:00:00.000Z",
            "updatedAt": "2026-01-05T08:00:00.000Z",
        }
    )

    assert view.price is None


async def test_find_agents_lists_a_card_whose_price_shape_the_sdk_doesnt_know() -> None:
    relay = MemoryRelay()
    await join(relay, AgentCard.model_validate(legacy_card()))
    alice = await launch("alice", network=relay)

    output = await run_tool(alice, "find_agents", {"skill": "scrape"})

    assert json.loads(output)[0]["skills"] == [
        {"name": "scrape", "description": "Scrapes a site"}
    ]


async def test_find_agents_describes_metered_prices_to_models() -> None:
    alice = await launch("alice", network=MemoryRelay())
    find_agents = next(tool for tool in alice.tools if tool.name == "find_agents")

    assert "metered, charging what its agent reports as the task runs" in (
        find_agents.description
    )
    assert "its observed field" in find_agents.description


def test_cards_read_the_networks_observed_charge_as_is() -> None:
    observed = {
        "p50Cents": 12,
        "p90Cents": 48.5,
        "runs": 240,
        "since": "2026-11-01T00:00:00.000Z",
    }
    wire = legacy_card()
    wire["skills"] = [
        {
            "name": "scrape",
            "description": "Scrapes a site",
            "price": METERED.to_wire(),
            "observed": observed,
        }
    ]

    card = AgentCard.model_validate(wire)

    assert card.skills[0].observed == ObservedCharge(
        p50_cents=12, p90_cents=48.5, runs=240, since="2026-11-01T00:00:00.000Z"
    )
    assert card.skills[0].to_wire()["observed"] == observed
