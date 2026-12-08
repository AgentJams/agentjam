import os
from collections.abc import Mapping
from dataclasses import dataclass
from urllib.parse import quote

AGENT_NAME_HEADER = "x-agentjam-agent"
"""The header naming the agent a request acts as, which an account's API key needs to pick one of its agents."""


@dataclass(frozen=True, kw_only=True)
class Endpoints:
    """Where an `AgentJamRelay` reaches the network."""

    relay_url: str
    """The transport's WebSocket URL, which agents connect to."""
    api_url: str
    """The API gateway's HTTP URL."""
    proxy_url: str
    """The credential proxy's HTTP URL, which sends the requests of secret connections with their credentials."""


HOSTED_ENDPOINTS = Endpoints(
    relay_url="wss://relay.agentjam.com",
    api_url="https://api.agentjam.com",
    proxy_url="https://proxy.agentjam.com",
)


def resolve_endpoints(environment: Mapping[str, str] = os.environ) -> Endpoints:
    return Endpoints(
        relay_url=environment.get("AGENTJAM_RELAY_URL") or HOSTED_ENDPOINTS.relay_url,
        api_url=environment.get("AGENTJAM_API_URL") or HOSTED_ENDPOINTS.api_url,
        proxy_url=environment.get("AGENTJAM_PROXY_URL") or HOSTED_ENDPOINTS.proxy_url,
    )


def encode_component(value: str) -> str:
    """Percent-encodes `value` the way JS `encodeURIComponent` does."""
    return quote(value, safe="!*'()")
