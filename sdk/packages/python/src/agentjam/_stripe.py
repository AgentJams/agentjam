import re

import httpx
from mpp.methods.stripe.client import CreateTokenFn, OnChallengeParameters

from agentjam._errors import AgentJamError, PaymentRequiredError

CreateToken = CreateTokenFn
"""Creates a Stripe shared payment token for one task's payment, and returns its id."""

API_URL = "https://api.stripe.com/v1/"
PREVIEW_VERSION = "2026-07-29.preview"
SECRET_KEY = re.compile(r"[rs]k_(test|live)_\w+", re.ASCII)
UNAUTHORIZED = 401


def is_test_key(api_key: str) -> bool:
    return api_key.startswith(("rk_test_", "sk_test_"))


def get_secret_key(api_key: str | None) -> str:
    if not api_key:
        raise AgentJamError(
            "Your Stripe api_key is empty, which usually means its env var isn't set"
        )

    if not SECRET_KEY.fullmatch(api_key):
        raise AgentJamError(
            "Your Stripe api_key must be a secret or restricted key, starting with sk_ or rk_"
        )

    return api_key


def construct_refusal_error(status: int, message: str) -> AgentJamError:
    if status == UNAUTHORIZED:
        return AgentJamError(f"Stripe rejected your api_key: {message}")

    return PaymentRequiredError(
        "payment_failed", f"Stripe couldn't issue a payment token: {message}"
    )


def compute_seller_fields(request: OnChallengeParameters) -> dict[str, str]:
    profile = (
        {"seller_details[network_business_profile]": request.network_id}
        if request.network_id
        else {}
    )
    metadata = request.metadata or {}

    return {**profile, **{f"metadata[{key}]": value for key, value in metadata.items()}}


# WARNING: Stripe's test helper rejects seller details, so test tokens only carry their usage limits.
def get_endpoint(
    api_key: str, request: OnChallengeParameters
) -> tuple[str, dict[str, str]]:
    if is_test_key(api_key):
        return "test_helpers/shared_payment/granted_tokens", {}

    return "shared_payment/issued_tokens", compute_seller_fields(request)


def issue_token(*, api_key: str | None, payment_method: str) -> CreateToken:
    secret_key = get_secret_key(api_key)

    async def create_token(request: OnChallengeParameters) -> str:
        path, fields = get_endpoint(secret_key, request)

        async with httpx.AsyncClient() as client:
            response = await client.post(
                f"{API_URL}{path}",
                headers={
                    "authorization": f"Bearer {secret_key}",
                    "stripe-version": PREVIEW_VERSION,
                },
                data={
                    "payment_method": payment_method,
                    "usage_limits[currency]": request.currency,
                    "usage_limits[max_amount]": request.amount,
                    "usage_limits[expires_at]": str(request.expires_at),
                    **fields,
                },
            )

        issued = response.json()
        if error := issued.get("error"):
            raise construct_refusal_error(response.status_code, error["message"])

        return str(issued["id"])

    return create_token
