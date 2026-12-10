"""Grafana: instance connections through a service account token, and alert triggers."""

from collections.abc import Mapping, Sequence
from typing import Literal, get_args

from agentjam._grafana_alerts import (
    GrafanaAlertData,
    grafana_triggers,
    grafana_webhooks,
)
from agentjam._presets import SecretPlatform, construct_secret_preset
from agentjam._types import AllowedRequest, SecretConnection

GrafanaField = Literal["baseUrl", "token"]

GRAFANA = SecretPlatform(provider="grafana", fields=get_args(GrafanaField))


def grafana_connection(
    *,
    allow: Sequence[AllowedRequest] | None = None,
    descriptions: Mapping[GrafanaField, str] | None = None,
) -> SecretConnection:
    """Connects a skill to a Grafana instance with a service account token.

    The human enters it in the platform's form, and tasks reach Grafana through `connection_fetch()`.

    Args:
        allow: The only requests the skill may send with the credential. Defaults to any request under the base URL.
        descriptions: What the human should enter, by field name among `baseUrl` and `token`, replacing the defaults.

    Returns:
        A connection to list in a skill's `connections`.

    Raises:
        AgentJamError: If an allowed request is invalid, or `descriptions` names a field the connection doesn't ask for.
    """
    return construct_secret_preset(GRAFANA, allow, descriptions)


__all__ = [
    "GrafanaAlertData",
    "GrafanaField",
    "grafana_connection",
    "grafana_triggers",
    "grafana_webhooks",
]
