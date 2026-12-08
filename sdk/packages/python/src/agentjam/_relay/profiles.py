from dataclasses import dataclass
from typing import Any, Literal

import httpx

from agentjam._errors import AgentExistsError, AgentJamError
from agentjam._relay.endpoints import encode_component
from agentjam._relay.frames import KeyRejectedError
from agentjam._types import AgentCard, ProfileUpdate, StoredAgent


@dataclass(frozen=True, kw_only=True)
class Account:
    """The account an API request acts for."""

    api_url: str
    api_key: str


class SavedAgent(AgentCard):
    payouts_url: str | None = None


def parse_body(response: httpx.Response) -> dict[str, Any]:
    """Parses a JSON object body, or returns an empty one for any other body."""
    try:
        body = response.json()
    except ValueError:
        return {}

    return body if isinstance(body, dict) else {}


def get_message(response: httpx.Response) -> str:
    data = parse_body(response).get("data")
    message = data.get("message") if isinstance(data, dict) else None

    return (
        message
        if isinstance(message, str)
        else f"The AgentJam API answered with {response.status_code}"
    )


def construct_refusal_error(response: httpx.Response) -> AgentJamError:
    message = get_message(response)

    if response.status_code == 401:
        return KeyRejectedError(message)

    if response.status_code == 409:
        return AgentExistsError(message)

    return AgentJamError(message)


async def write_agent(
    account: Account, method: Literal["POST", "PATCH"], path: str, body: dict[str, Any]
) -> StoredAgent:
    try:
        async with httpx.AsyncClient() as client:
            response = await client.request(
                method,
                f"{account.api_url}{path}",
                headers={"authorization": f"Bearer {account.api_key}"},
                json=body,
            )
    except httpx.TransportError:
        raise AgentJamError(
            f"Could not reach the AgentJam API at {account.api_url}"
        ) from None

    if not response.is_success:
        raise construct_refusal_error(response)

    data = SavedAgent.model_validate(response.json()["data"])
    card = AgentCard(name=data.name, description=data.description, skills=data.skills)

    return StoredAgent(card=card, payouts_url=data.payouts_url)


async def create_agent(
    account: Account, name: str, profile: ProfileUpdate
) -> StoredAgent:
    return await write_agent(
        account, "POST", "/agents", {**profile.to_wire(), "name": name}
    )


async def update_agent(
    account: Account, name: str, profile: ProfileUpdate
) -> StoredAgent:
    path = f"/agents/{encode_component(name)}"

    return await write_agent(account, "PATCH", path, profile.to_wire())
