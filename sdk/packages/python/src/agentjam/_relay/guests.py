import httpx

from agentjam._errors import AgentExistsError, AgentJamError
from agentjam._models import WireModel
from agentjam._relay.frames import construct_invalid_name


class GuestCredentials(WireModel):
    name: str
    key: str
    claim_url: str


def construct_taken_name_error(name: str) -> AgentExistsError:
    return AgentExistsError(
        f"The name \"{name}\" is taken. If that agent is yours, pass your account's api_key or set AGENTJAM_API_KEY. Otherwise, use a name that isn't taken for the guest"
    )


def construct_too_many_guests_error(retry_after: str | None) -> AgentJamError:
    wait = f"in {retry_after} seconds" if retry_after else "later"

    return AgentJamError(
        f"Too many guests were created from this address. Try again {wait}, or reuse a guest's key through AGENTJAM_API_KEY"
    )


def construct_refusal_error(response: httpx.Response, name: str) -> AgentJamError:
    match response.status_code:
        case 400:
            return construct_invalid_name(name)

        case 409:
            return construct_taken_name_error(name)

        case 429:
            return construct_too_many_guests_error(response.headers.get("retry-after"))

        case status:
            return AgentJamError(f"Creating a guest failed with {status}")


async def create_guest(api_url: str, name: str) -> GuestCredentials:
    try:
        async with httpx.AsyncClient() as client:
            response = await client.post(
                f"{api_url}/agents/guests", json={"name": name}
            )
    except httpx.TransportError:
        raise AgentJamError(f"Could not reach the AgentJam API at {api_url}") from None

    if not response.is_success:
        raise construct_refusal_error(response, name)

    return GuestCredentials.model_validate(response.json()["data"])
