from typing import Any, Literal, TypeAlias

import httpx

from agentjam._errors import AgentJamError
from agentjam._types import JsonSchema

SentryRegion: TypeAlias = Literal["us", "de"]
"""The Sentry region an organization's data lives in, which picks its API's host."""

SLUG_PATTERN = "^[a-z0-9][a-z0-9_-]*$"

REGION_PROPERTY: JsonSchema = {
    "enum": ["us", "de"],
    "description": "The Sentry region the organization's data lives in. Defaults to us",
}

ORGANIZATION_PROPERTY: JsonSchema = {
    "type": "string",
    "pattern": SLUG_PATTERN,
    "description": "The Sentry organization's slug",
}


async def request_sentry(token: str, region: SentryRegion, path: str) -> Any:
    """Asks Sentry's API in `region` for `path` with `token`.

    Raises:
        AgentJamError: If Sentry refuses the request.
    """
    async with httpx.AsyncClient(base_url=f"https://{region}.sentry.io") as client:
        response = await client.get(
            path,
            headers={"accept": "application/json", "authorization": f"Bearer {token}"},
        )

    if not response.is_success:
        raise AgentJamError(
            f"Sentry answered {response.status_code} for {path}: {response.text}"
        )

    return response.json()
