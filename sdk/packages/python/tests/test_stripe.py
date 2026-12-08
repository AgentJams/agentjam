from collections.abc import Iterator
from urllib.parse import parse_qsl

import pytest
import respx
from mpp import Challenge
from mpp.methods.stripe.client import OnChallengeParameters

from agentjam._errors import AgentJamError, PaymentRequiredError
from agentjam._stripe import issue_token

STRIPE_API = "https://api.stripe.com/v1"


def construct_challenge(
    metadata: dict[str, str] | None = None,
) -> OnChallengeParameters:
    return OnChallengeParameters(
        amount="500",
        challenge=Challenge(
            id="c", method="stripe", intent="charge", request={}, realm="agentjam"
        ),
        currency="usd",
        external_id=None,
        expires_at=1_900_000_000,
        metadata=metadata,
        network_id="profile_seller",
        payment_method_types=["card"],
        payment_method="pm_card_visa",
    )


@pytest.fixture
def router() -> Iterator[respx.MockRouter]:
    with respx.mock(base_url=STRIPE_API) as router:
        yield router


async def test_grants_a_test_token_through_stripes_test_helper_for_a_test_key(
    router: respx.MockRouter,
) -> None:
    route = router.post("/test_helpers/shared_payment/granted_tokens").respond(
        json={"id": "spt_issued"}
    )
    create = issue_token(api_key="sk_test_buyer", payment_method="pm_saved")

    assert await create(construct_challenge()) == "spt_issued"

    request = route.calls.last.request
    assert request.headers["authorization"] == "Bearer sk_test_buyer"
    assert request.headers["stripe-version"] == "2026-07-29.preview"
    assert dict(parse_qsl(request.content.decode())) == {
        "payment_method": "pm_saved",
        "usage_limits[currency]": "usd",
        "usage_limits[max_amount]": "500",
        "usage_limits[expires_at]": "1900000000",
    }


async def test_issues_a_live_token_to_the_sellers_profile_with_the_challenges_metadata(
    router: respx.MockRouter,
) -> None:
    route = router.post("/shared_payment/issued_tokens").respond(
        json={"id": "spt_issued"}
    )
    create = issue_token(api_key="rk_live_buyer", payment_method="pm_saved")

    await create(construct_challenge({"task": "paint"}))

    fields = dict(parse_qsl(route.calls.last.request.content.decode()))
    assert fields["seller_details[network_business_profile]"] == "profile_seller"
    assert fields["metadata[task]"] == "paint"


async def test_reports_an_api_key_stripe_rejects_as_a_setup_error(
    router: respx.MockRouter,
) -> None:
    error = {"message": "Invalid API Key provided: sk_test_***uyer"}
    router.post("/test_helpers/shared_payment/granted_tokens").respond(
        401, json={"error": error}
    )
    create = issue_token(api_key="sk_test_buyer", payment_method="pm_saved")

    with pytest.raises(AgentJamError) as caught:
        await create(construct_challenge())

    assert not isinstance(caught.value, PaymentRequiredError)
    assert str(caught.value) == (
        "Stripe rejected your api_key: Invalid API Key provided: sk_test_***uyer"
    )


async def test_reports_stripes_reason_when_it_wont_issue_a_token(
    router: respx.MockRouter,
) -> None:
    error = {"message": "No such PaymentMethod: 'pm_saved'"}
    router.post("/test_helpers/shared_payment/granted_tokens").respond(
        400, json={"error": error}
    )
    create = issue_token(api_key="sk_test_buyer", payment_method="pm_saved")

    with pytest.raises(PaymentRequiredError) as caught:
        await create(construct_challenge())

    assert caught.value.reason == "payment_failed"
    assert str(caught.value) == (
        "Stripe couldn't issue a payment token: No such PaymentMethod: 'pm_saved'"
    )


@pytest.mark.parametrize(
    ("api_key", "message"),
    [
        (None, "^Your Stripe api_key is empty"),
        ("sk_test_buyer\n", "must be a secret or restricted key"),
        ("sk_test_bü", "must be a secret or restricted key"),
    ],
)
def test_refuses_an_unusable_api_key_up_front(
    api_key: str | None, message: str
) -> None:
    with pytest.raises(AgentJamError, match=message):
        issue_token(api_key=api_key, payment_method="pm_saved")
