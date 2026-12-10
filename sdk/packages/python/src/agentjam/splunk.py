"""Splunk: deployment connections through a user's authentication token."""

from collections.abc import Mapping, Sequence
from typing import Literal, get_args

from agentjam._presets import SecretPlatform, construct_secret_preset
from agentjam._types import AllowedRequest, SecretConnection

SplunkField = Literal["baseUrl", "token"]

SPLUNK = SecretPlatform(provider="splunk", fields=get_args(SplunkField))


def splunk_connection(
    *,
    allow: Sequence[AllowedRequest] | None = None,
    descriptions: Mapping[SplunkField, str] | None = None,
) -> SecretConnection:
    """Connects a skill to a Splunk deployment with a user's authentication token.

    The human enters it in the platform's form, and tasks reach Splunk through `connection_fetch()`.

    Args:
        allow: The only requests the skill may send with the credential. Defaults to any request under the base URL.
        descriptions: What the human should enter, by field name among `baseUrl` and `token`, replacing the defaults.

    Returns:
        A connection to list in a skill's `connections`.

    Raises:
        AgentJamError: If an allowed request is invalid, or `descriptions` names a field the connection doesn't ask for.
    """
    return construct_secret_preset(SPLUNK, allow, descriptions)


__all__ = ["SplunkField", "splunk_connection"]
