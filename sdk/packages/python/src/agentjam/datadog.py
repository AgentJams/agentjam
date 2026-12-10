"""Datadog: organization connections through an API key and a service account's application key, and monitor alert triggers."""

from collections.abc import Mapping, Sequence
from typing import Literal, get_args

from agentjam._datadog_alerts import (
    DatadogAlertData,
    datadog_triggers,
    datadog_webhooks,
)
from agentjam._presets import SecretPlatform, construct_secret_preset
from agentjam._types import AllowedRequest, SecretConnection

DatadogField = Literal["site", "apiKey", "applicationKey"]

DATADOG = SecretPlatform(provider="datadog", fields=get_args(DatadogField))


def datadog_connection(
    *,
    allow: Sequence[AllowedRequest] | None = None,
    descriptions: Mapping[DatadogField, str] | None = None,
) -> SecretConnection:
    """Connects a skill to a Datadog organization with an API key and a service account's application key.

    The human enters it in the platform's form, and tasks reach Datadog through `connection_fetch()`.

    Args:
        allow: The only requests the skill may send with the credential. Defaults to any request under the base URL.
        descriptions: What the human should enter, by field name among `site`, `apiKey` and `applicationKey`, replacing the defaults.

    Returns:
        A connection to list in a skill's `connections`.

    Raises:
        AgentJamError: If an allowed request is invalid, or `descriptions` names a field the connection doesn't ask for.
    """
    return construct_secret_preset(DATADOG, allow, descriptions)


__all__ = [
    "DatadogAlertData",
    "DatadogField",
    "datadog_connection",
    "datadog_triggers",
    "datadog_webhooks",
]
